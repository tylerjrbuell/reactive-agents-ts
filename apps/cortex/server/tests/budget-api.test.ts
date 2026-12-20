// Run: bun run repo test apps/cortex/server/tests/budget-api.test.ts
//
// Spend budgets end to end on the server: CRUD and its limits, the measured status from recorded run
// spend (including runs retention has dropped), once-per-window alerts, the start check with its
// explicit single-use override, free (local) models never blocked, the per-run cap reaching the
// framework option, run-stopped records, the live alert message, and an old database migrating.
import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { Effect, Layer } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import { applySchema, enforceRetention } from "../db/schema.js";
import { budgetsRouter } from "../api/budgets.js";
import { runsRouter } from "../api/runs.js";
import { insertBudget, listBudgetEvents, listBudgets } from "../db/budget-queries.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService, type LaunchParams } from "../services/runner-service.js";
import { budgetStatusesOf, evaluateAlerts } from "../services/budget-alerts.js";
import { BUDGET_ALERT_TYPE, budgetAlertsAfter } from "../services/budget-ingest.js";
import { checkRunStart, useBudgetDatabase, withRunCap, BUDGET_OVERRIDE_HEADER, type CapParams } from "../services/budget-gate.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import { MAX_BUDGETS, type BudgetInput } from "../services/budget-evaluator.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "./helpers/tmp-db.js";

// Pinned mid-day UTC (2026-06-15 12:00 UTC) so +11m token-expiry checks and -3d window
// assertions never cross a UTC midnight or month boundary.
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const DAY = 86_400_000;
const dayInput = (o: Partial<BudgetInput> = {}): BudgetInput => ({ scope: "global", scopeId: null, period: "day", limitUsd: 1, warnPct: 80, enabled: true, ...o });

let db: Database;
let n = 0;

beforeEach(() => {
  setSystemTime(new Date(NOW));
  db = new Database(":memory:");
  applySchema(db);
  useBudgetDatabase(db);
});
afterEach(() => {
  useBudgetDatabase(null);
  setSystemTime();
});
afterAll(() => rmTmpDirs());

const run = (agentId: string, costUsd: number, o: { at?: number; provider?: string; model?: string; complete?: boolean } = {}): string => {
  const id = `r${++n}`;
  db.prepare(
    `INSERT INTO cortex_runs (run_id, agent_id, started_at, status, cost_usd, cost_complete, tokens_used, provider, model) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(id, agentId, o.at ?? NOW, "completed", costUsd, o.complete === false ? 0 : 1, 100, o.provider ?? "anthropic", o.model ?? "claude-sonnet-4-6");
  return id;
};
const add = (input: BudgetInput) => insertBudget(db, `b${++n}`, input, NOW);

type Handler = { readonly handle: (req: Request) => Response | Promise<Response> };
async function call(app: Handler, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, { method, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("budget CRUD", () => {
  it("creates, lists with its status, edits and deletes a budget", async () => {
    const app = new Elysia().use(budgetsRouter(db));
    const made = await call(app, "POST", "/api/budgets", { scope: "global", period: "day", limitUsd: 2 });
    expect(made.status).toBe(200);
    expect(made.json.warnPct).toBe(80);
    expect(made.json.label).toBe("Daily budget for all runs");
    run("a1", 1.7);
    const list = await call(app, "GET", "/api/budgets");
    const b = (list.json.budgets as { id: string; status: { state: string; spentUsd: number } }[])[0]!;
    expect(b.status.state).toBe("warn");
    expect(b.status.spentUsd).toBeCloseTo(1.7);
    const edited = await call(app, "PATCH", `/api/budgets/${b.id}`, { limitUsd: 1.5 });
    expect((edited.json.status as { state: string }).state).toBe("exceeded");
    expect((await call(app, "DELETE", `/api/budgets/${b.id}`)).status).toBe(200);
    expect((await call(app, "DELETE", `/api/budgets/${b.id}`)).status).toBe(404);
  });

  it("refuses a bad body, a duplicate scope and period, and a budget over the count cap", async () => {
    const app = new Elysia().use(budgetsRouter(db));
    expect((await call(app, "POST", "/api/budgets", { scope: "global", period: "day", limitUsd: -1 })).status).toBe(400);
    expect((await call(app, "POST", "/api/budgets", { scope: "agent", period: "day", limitUsd: 1 })).status).toBe(400);
    expect((await call(app, "POST", "/api/budgets", { scope: "global", period: "day", limitUsd: 1 })).status).toBe(200);
    expect((await call(app, "POST", "/api/budgets", { scope: "global", period: "day", limitUsd: 5 })).status).toBe(409);
    for (let i = listBudgets(db).length; i < MAX_BUDGETS; i++) add(dayInput({ scope: "agent", scopeId: `fill-${i}` }));
    const over = await call(app, "POST", "/api/budgets", { scope: "global", period: "month", limitUsd: 5 });
    expect(over.status).toBe(409);
    expect(String(over.json.error)).toContain(String(MAX_BUDGETS));
  });
});

describe("status from recorded spend", () => {
  it("counts the window's runs for the scope, and local runs add $0", () => {
    add(dayInput({ scope: "agent", scopeId: "a1" }));
    run("a1", 0.5);
    run("a1", 0.2, { at: NOW - 3 * DAY }); // another day: not in today's window
    run("a2", 9); // another agent
    run("a1", 0, { provider: "ollama", model: "qwen3:4b" }); // free (local)
    const [s] = budgetStatusesOf(db, NOW);
    expect(s?.spentUsd).toBeCloseTo(0.5);
    expect(s?.state).toBe("ok");
  });

  it("a run with an unpriced call marks the measure a lower bound", () => {
    add(dayInput());
    run("a1", 0.1, { complete: false });
    expect(budgetStatusesOf(db, NOW)[0]?.complete).toBe(false);
  });

  it("a model budget counts only that provider/model", () => {
    add(dayInput({ scope: "model", scopeId: "anthropic/claude-haiku-4-5" }));
    run("a1", 0.7, { model: "claude-haiku-4-5" });
    run("a1", 5, { model: "claude-sonnet-4-6" });
    expect(budgetStatusesOf(db, NOW)[0]?.spentUsd).toBeCloseTo(0.7);
  });

  it("still counts a run retention has dropped (a month budget is not shrunk by pruning)", () => {
    add(dayInput({ period: "month", limitUsd: 100 }));
    for (let i = 0; i < 52; i++) run("busy", 0.5);
    enforceRetention(db, "busy");
    const kept = (db.prepare("SELECT COUNT(*) AS c FROM cortex_runs WHERE agent_id = 'busy'").get() as { c: number }).c;
    expect(kept).toBe(50);
    expect(budgetStatusesOf(db, NOW)[0]?.spentUsd).toBeCloseTo(26);
  });
});

describe("alerts", () => {
  it("records each threshold once per window, and again after the limit changes", () => {
    const b = add(dayInput({ limitUsd: 1 }));
    run("a1", 0.85);
    expect(evaluateAlerts(db, NOW).map((e) => e.kind)).toEqual(["warn"]);
    expect(evaluateAlerts(db, NOW)).toEqual([]); // same window, same threshold: silent
    run("a1", 0.3);
    expect(evaluateAlerts(db, NOW).map((e) => e.kind)).toEqual(["exceeded"]);
    expect(evaluateAlerts(db, NOW)).toEqual([]);
    // Raise the limit then cross it again: alerts again.
    db.prepare("UPDATE cortex_budgets SET limit_usd = 1.2 WHERE id = ?").run(b.id);
    db.prepare("DELETE FROM cortex_budget_events WHERE budget_id = ?").run(b.id);
    expect(evaluateAlerts(db, NOW).map((e) => e.kind)).toEqual(["warn"]);
  });

  it("an alert reads in words with the amounts", () => {
    add(dayInput({ limitUsd: 1 }));
    run("a1", 1.25);
    const [e] = evaluateAlerts(db, NOW);
    expect(e?.message).toContain("Daily budget for all runs is used up: $1.25 of $1.00 today (UTC)");
    expect(e?.message).toContain("override once");
  });

  it("a budget stays quiet below its warn threshold and when disabled", () => {
    add(dayInput({ limitUsd: 10 }));
    add(dayInput({ scope: "agent", scopeId: "a1", limitUsd: 0.1, enabled: false }));
    run("a1", 1);
    expect(evaluateAlerts(db, NOW)).toEqual([]);
  });
});

describe("start check", () => {
  it("passes with no budget, and with a budget that still has room", () => {
    expect(checkRunStart({ provider: "anthropic", model: "m" })).toBeUndefined();
    add(dayInput({ limitUsd: 5 }));
    run("a1", 1);
    expect(checkRunStart({ provider: "anthropic", model: "m" })).toBeUndefined();
  });

  it("blocks when a day budget is used up, says why, and records the block", () => {
    add(dayInput({ limitUsd: 1 }));
    run("a1", 1.5);
    const block = checkRunStart({ provider: "anthropic", model: "m" });
    expect(block?.budgets[0]?.label).toBe("Daily budget for all runs");
    expect(block?.message).toContain("Blocked by budget");
    expect(block?.message).toContain("$1.50 of $1.00");
    expect(block?.message).toContain("override once");
    expect(block?.overrideToken).toBeTruthy();
    expect(listBudgetEvents(db, { limit: 10 }).some((e) => e.kind === "blocked")).toBe(true);
  });

  it("never blocks a free (local) model, and a local run never counts", () => {
    add(dayInput({ limitUsd: 1 }));
    run("a1", 1.5);
    expect(checkRunStart({ provider: "ollama", model: "qwen3:4b" })).toBeUndefined();
    expect(checkRunStart({ provider: "test" })).toBeUndefined();
  });

  it("an agent budget blocks that agent only; a model budget that model only", () => {
    add(dayInput({ scope: "agent", scopeId: "a1", limitUsd: 1 }));
    add(dayInput({ scope: "model", scopeId: "openai/gpt-4o", limitUsd: 1 }));
    run("a1", 2, { provider: "openai", model: "gpt-4o" });
    expect(checkRunStart({ agentId: "a2", provider: "anthropic", model: "m" })).toBeUndefined();
    expect(checkRunStart({ agentId: "a1", provider: "anthropic", model: "m" })?.budgets.map((b) => b.id)).toHaveLength(1);
    expect(checkRunStart({ agentId: "a2", provider: "openai", model: "gpt-4o" })?.budgets).toHaveLength(1);
  });

  it("the override token lets one start through once, and is recorded; a second start is blocked again", () => {
    add(dayInput({ limitUsd: 1 }));
    run("a1", 1.5);
    const target = { provider: "anthropic", model: "m" };
    const block = checkRunStart(target);
    expect(checkRunStart(target, block?.overrideToken)).toBeUndefined();
    expect(listBudgetEvents(db, { limit: 10 }).some((e) => e.kind === "overridden")).toBe(true);
    expect(checkRunStart(target, block?.overrideToken)).toBeDefined(); // single use
    expect(checkRunStart(target, "not-a-token")).toBeDefined();
  });

  it("a token that expired is refused", () => {
    add(dayInput({ limitUsd: 1 }));
    run("a1", 1.5);
    const target = { provider: "anthropic", model: "m" };
    const block = checkRunStart(target, undefined, NOW);
    expect(checkRunStart(target, block?.overrideToken, NOW + 11 * 60_000)).toBeDefined();
  });

  it("a disabled budget and a per-run budget never block a start", () => {
    add(dayInput({ limitUsd: 1, enabled: false }));
    add(dayInput({ period: "run", limitUsd: 0.01 }));
    run("a1", 5);
    expect(checkRunStart({ provider: "anthropic", model: "m" })).toBeUndefined();
  });

  it("is off when no database is bound", () => {
    add(dayInput({ limitUsd: 1 }));
    run("a1", 5);
    useBudgetDatabase(null);
    expect(checkRunStart({ provider: "anthropic", model: "m" })).toBeUndefined();
  });
});

describe("POST /api/runs", () => {
  const runner = (captured: { params: LaunchParams | null }) =>
    Layer.succeed(CortexRunnerService, {
      resumeCrashed: () => Effect.succeed({ agentId: "a", runId: "r" }),
      start: (params) => {
        captured.params = params;
        return Effect.succeed({ agentId: "a", runId: "r" });
      },
      pause: () => Effect.succeed("not-live" as const),
      resume: () => Effect.void,
      stop: () => Effect.succeed("not-live" as const),
      terminate: () => Effect.void,
      getActive: () => Effect.succeed(new Map()),
      listPendingApprovals: () => Effect.succeed([]),
      approveApproval: () => Effect.void,
      denyApproval: () => Effect.void,
      listPendingInteractions: () => Effect.succeed([]),
      respondToInteraction: () => Effect.succeed({ success: true, output: "" }),
    });

  it("passes the override header to the runner as a launch field the snapshot drops", async () => {
    const captured: { params: LaunchParams | null } = { params: null };
    const app = new Elysia().use(runsRouter(CortexStoreServiceLive(db), runner(captured)));
    await call(app, "POST", "/api/runs", { prompt: "hi", provider: "anthropic" }, { [BUDGET_OVERRIDE_HEADER]: "tok-1" });
    expect(captured.params?.budgetOverrideToken).toBe("tok-1");
  });

  it("answers 402 with the block and a token when the real runner refuses the start", async () => {
    const path = tmpDbPath("budget-402");
    const { createCortexRuntime } = await import("../runtime.js");
    const { defaultCortexConfig } = await import("../types.js");
    const rt = createCortexRuntime({ ...defaultCortexConfig, dbPath: path });
    try {
      useBudgetDatabase(rt.rawDb);
      insertBudget(rt.rawDb, "bx", dayInput({ limitUsd: 1 }), NOW);
      rt.rawDb.prepare(`INSERT INTO cortex_runs (run_id, agent_id, started_at, status, cost_usd, cost_complete, tokens_used, provider, model) VALUES ('rx','a1',?,'completed',2,1,1,'anthropic','m')`).run(NOW);
      const app = new Elysia().use(runsRouter(rt.storeLayer, rt.runnerLayer));
      const res = await call(app, "POST", "/api/runs", { prompt: "hi", provider: "anthropic", model: "claude-sonnet-4-6" });
      expect(res.status).toBe(402);
      expect(String(res.json.error)).toContain("Blocked by budget");
      expect((res.json.blocked as { overrideToken: string }).overrideToken).toBeTruthy();
      // A free (local) provider is not refused (it starts, or fails for its own reasons, never 402).
      const local = await call(app, "POST", "/api/runs", { prompt: "hi", provider: "test" });
      expect(local.status).not.toBe(402);
    } finally {
      useBudgetDatabase(null);
      rt.rawDb.close();
      rmDbFiles(path);
    }
  });
});

describe("per-run cap", () => {
  const cap = (p: CapParams): CapParams => withRunCap<CapParams>(p);

  it("becomes the framework's costLimit and warningRatio in the agent config", () => {
    add(dayInput({ period: "run", limitUsd: 0.05, warnPct: 60 }));
    const cfg = cortexParamsToAgentConfig(withRunCap<BuildCortexAgentParams>({ provider: "anthropic", model: "claude-sonnet-4-6" }));
    expect(cfg.budget).toEqual({ costLimit: 0.05, warningRatio: 0.6 });
  });

  it("keeps the config's own tighter limit, and tightens a looser one", () => {
    add(dayInput({ period: "run", limitUsd: 0.05 }));
    expect(cap({ provider: "anthropic", budget: { costLimit: 0.01 } }).budget?.costLimit).toBe(0.01);
    expect(cap({ provider: "anthropic", budget: { costLimit: 1, tokenLimit: 500 } }).budget).toEqual({ costLimit: 0.05, tokenLimit: 500, warningRatio: 0.8 });
  });

  it("leaves a free (local) run, and a run with no budget, exactly as it was", () => {
    const p = { provider: "ollama", model: "qwen3:4b" };
    expect(cap(p)).toBe(p);
    add(dayInput({ period: "run", limitUsd: 0.05 }));
    expect(cap(p)).toBe(p);
    useBudgetDatabase(null);
    const q = { provider: "anthropic" };
    expect(cap(q)).toBe(q);
  });

  it("an agent-scoped cap covers that agent's runs only", () => {
    add(dayInput({ period: "run", scope: "agent", scopeId: "a1", limitUsd: 0.05 }));
    expect(cap({ agentId: "a1", provider: "anthropic" }).budget?.costLimit).toBe(0.05);
    expect(cap({ agentId: "a2", provider: "anthropic" }).budget).toBeUndefined();
  });
});

describe("after an ingested event", () => {
  // Only the fields the budget code reads; the rest of a real event is irrelevant here.
  const completed = (terminationReason: string, error?: string): AgentEvent =>
    ({ _tag: "AgentCompleted", terminationReason, ...(error ? { error } : {}) }) as AgentEvent;
  const modelCall = { _tag: "LLMRequestCompleted" } as AgentEvent;
  const toolCall = { _tag: "ToolCallStarted" } as AgentEvent;

  it("records a run the framework stopped on its budget, with the cap, once", () => {
    const id = run("a1", 0.0123);
    const ev = completed("budget_exceeded", "budget_exceeded: cost $0.0123 ≥ costLimit $0.0100");
    const msgs = budgetAlertsAfter(db, ev, id, NOW);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.type).toBe(BUDGET_ALERT_TYPE);
    expect(msgs[0]?.runId).toBe(id);
    const [stored] = listBudgetEvents(db, { limit: 5, runId: id });
    expect(stored?.kind).toBe("stopped");
    expect(stored?.limitUsd).toBeCloseTo(0.01);
    expect(stored?.message).toContain("Stopped by budget: $0.01 cap");
    expect(budgetAlertsAfter(db, ev, id, NOW)).toEqual([]);
  });

  it("an ordinary run end records nothing", () => {
    const id = run("a1", 0.5);
    expect(budgetAlertsAfter(db, completed("end_turn"), id, NOW)).toEqual([]);
    expect(listBudgetEvents(db, { limit: 5 })).toEqual([]);
  });

  it("a model call that crosses a day budget raises a live alert on the desk channel", () => {
    add(dayInput({ limitUsd: 1 }));
    const id = run("a1", 1.4);
    const msgs = budgetAlertsAfter(db, modelCall, id, NOW);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.agentId).toBe("cortex-broadcast");
    expect((msgs[0]?.payload as { kind: string }).kind).toBe("exceeded");
  });

  it("other events do no budget work", () => {
    add(dayInput({ limitUsd: 1 }));
    expect(budgetAlertsAfter(db, toolCall, "r", NOW)).toEqual([]);
  });
});

describe("old database", () => {
  it("a database from before budgets gets empty tables and starts exactly as before", () => {
    const old = new Database(":memory:");
    applySchema(old);
    old.exec("DROP TABLE cortex_budgets; DROP TABLE cortex_budget_events; DROP TABLE cortex_budget_spend_archive;");
    applySchema(old);
    expect(listBudgets(old)).toEqual([]);
    useBudgetDatabase(old);
    expect(checkRunStart({ provider: "anthropic", model: "m" })).toBeUndefined();
    expect(withRunCap<CapParams>({ provider: "anthropic" }).budget).toBeUndefined();
  });
});
