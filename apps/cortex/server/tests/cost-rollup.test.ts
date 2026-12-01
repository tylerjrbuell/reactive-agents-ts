import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../db/schema.js";
import { costsRouter } from "../api/costs.js";
import { UNATTRIBUTED_PURPOSE, type CostBucket, type CostRollup, type RunCostBreakdown } from "../services/cost-rollup.js";

const DAY = 86_400_000;
const now = Date.now();
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

let db: Database;
let seq = 0;

const run = (runId: string, agentId: string, startedAt: number, costUsd: number, tokensUsed: number, o: { complete?: boolean; provider?: string; model?: string } = {}) =>
  db
    .prepare(`INSERT INTO cortex_runs (run_id, agent_id, started_at, status, cost_usd, cost_complete, tokens_used, provider, model) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(runId, agentId, startedAt, "completed", costUsd, o.complete === false ? 0 : 1, tokensUsed, o.provider ?? "anthropic", o.model ?? "claude-sonnet-4-6");

const ev = (agentId: string, runId: string, type: string, payload: Record<string, unknown>) =>
  db
    .prepare(`INSERT INTO cortex_events (agent_id, run_id, seq, ts, type, payload) VALUES (?,?,?,?,?,?)`)
    .run(agentId, runId, seq++, now, type, JSON.stringify({ _tag: type, ...payload }));

const exchange = (agentId: string, runId: string, purpose: string | undefined, model: string, tokensIn: number, tokensOut: number, costUsd?: number, provider = "anthropic") =>
  ev(agentId, runId, "LLMExchangeEmitted", {
    provider,
    model,
    ...(purpose ? { purpose } : {}),
    messages: [{ role: "user", content: "x".repeat(200) }],
    response: { content: "ok", tokensIn, tokensOut, ...(costUsd !== undefined ? { costUsd } : {}) },
  });

const agent = (id: string, name: string) =>
  db.prepare(`INSERT INTO cortex_agents (agent_id, name, config) VALUES (?,?,?)`).run(id, name, "{}");

const pick = (buckets: readonly CostBucket[], key: string): CostBucket => {
  const found = buckets.find((b) => b.key === key);
  if (!found) throw new Error(`no bucket ${key}`);
  return found;
};

const app = () => costsRouter(db);
async function get(path: `/api/costs/rollup${string}`): Promise<CostRollup>;
async function get(path: `/api/runs/${string}/cost-breakdown`): Promise<RunCostBreakdown>;
async function get(path: string): Promise<CostRollup | RunCostBreakdown> {
  return (await app().handle(new Request(`http://localhost${path}`))).json() as Promise<CostRollup | RunCostBreakdown>;
}

beforeAll(() => {
  db = openDatabase(":memory:");
  agent("a1", "Researcher");
  // r1 (today, a1, sonnet): think 0.010 + think 0.020 + classify 0.002; the stored total 0.040 adds a 0.008 debrief the exchanges do not cover.
  run("r1", "a1", now, 0.04, 1200 + 700);
  exchange("a1", "r1", "think", "claude-sonnet-4-6", 400, 100, 0.01);
  exchange("a1", "r1", "think", "claude-sonnet-4-6", 500, 100, 0.02);
  exchange("a1", "r1", "classify", "claude-haiku-4-5", 90, 10, 0.002);
  // r2 (yesterday, a1): one verify call with no known price, run flagged incomplete.
  run("r2", "a1", now - DAY, 0, 300, { complete: false });
  exchange("a1", "r2", "verify", "claude-sonnet-4-6", 200, 100);
  // r3 (today, a2, local ollama, $0): real tokens, price known and free.
  run("r3", "a2", now, 0, 5000, { provider: "ollama", model: "qwen3:4b" });
  exchange("a2", "r3", "think", "qwen3:4b", 3000, 2000, 0, "ollama");
  // r4 (3 days ago, a2): legacy run, only LLMRequestCompleted (no purpose).
  run("r4", "a2", now - 3 * DAY, 0.5, 1000);
  ev("a2", "r4", "LLMRequestCompleted", { provider: "anthropic", model: "claude-sonnet-4-6", tokensUsed: 1000, tokensIn: 800, tokensOut: 200, estimatedCost: 0.5, priceSource: "price-book" });
  // r5: outside a 2-day window.
  run("r5", "a2", now - 40 * DAY, 9, 9000);
  exchange("a2", "r5", "think", "claude-sonnet-4-6", 9000, 0, 9);
});

afterAll(() => db.close());

describe("cost rollup", () => {
  it("totals per purpose: calls by what they were for, the run-total remainder as unattributed", async () => {
    const r = await get("/api/costs/rollup?days=30");
    const p = (k: string) => pick(r.byPurpose, k);
    expect(p("think").costUsd).toBeCloseTo(0.03, 10);
    expect(p("think").calls).toBe(3);
    expect(p("think").tokens).toBe(400 + 100 + 500 + 100 + 5000);
    expect(p("classify").costUsd).toBeCloseTo(0.002, 10);
    // r1's remainder (0.040 - 0.032 = 0.008) and the legacy run's call, both unattributed.
    expect(p(UNATTRIBUTED_PURPOSE).costUsd).toBeCloseTo(0.008 + 0.5, 10);
    expect(r.totals.costUsd).toBeCloseTo(0.04 + 0.5, 10);
    expect(r.byPurpose[0]?.key).toBe(UNATTRIBUTED_PURPOSE); // sorted by spend
    expect(r.sample).toMatchObject({ runs: 4, capped: false });
  });

  it("flags incomplete cost and still counts the tokens", async () => {
    const r = await get("/api/costs/rollup?days=30");
    const verify = pick(r.byPurpose, "verify");
    expect(verify).toMatchObject({ costUsd: 0, tokens: 300, costComplete: false });
    expect(r.totals.costComplete).toBe(false);
    const think = pick(r.byPurpose, "think");
    expect(think.costComplete).toBe(true);
  });

  it("a $0 local model shows its tokens and a complete $0", async () => {
    const r = await get("/api/costs/rollup?days=30");
    const local = pick(r.byModel, "ollama/qwen3:4b");
    expect(local).toMatchObject({ costUsd: 0, tokens: 5000, costComplete: true });
  });

  it("per day (UTC date of the run start), oldest first, and per agent with names", async () => {
    const r = await get("/api/costs/rollup?days=30");
    expect(r.byDay.map((b: { key: string }) => b.key)).toEqual([iso(now - 3 * DAY), iso(now - DAY), iso(now)]);
    const today = pick(r.byDay, iso(now));
    expect(today.costUsd).toBeCloseTo(0.04, 10);
    const a1 = pick(r.byAgent, "a1");
    expect(a1).toMatchObject({ label: "Researcher", runs: 2 });
    expect(a1.costUsd).toBeCloseTo(0.04, 10);
  });

  it("the window and the agent filter bound the runs", async () => {
    expect((await get("/api/costs/rollup?days=2")).sample.runs).toBe(3);
    expect((await get("/api/costs/rollup?days=365")).sample.runs).toBe(5);
    const a2 = await get("/api/costs/rollup?days=30&agentId=a2");
    expect(a2.agentId).toBe("a2");
    expect(a2.sample.runs).toBe(2);
    expect(a2.byAgent.map((b: { key: string }) => b.key)).toEqual(["a2"]);
  });

  it("one run's breakdown adds up to its stored total", async () => {
    const b = await get("/api/runs/r1/cost-breakdown");
    expect(b.source).toBe("exchanges");
    expect(b.totals.costUsd).toBeCloseTo(0.04, 10);
    expect(b.byPurpose.map((p: { key: string }) => p.key)).toEqual(["think", UNATTRIBUTED_PURPOSE, "classify"]);
    expect(b.byModel.map((m: { key: string }) => m.key).sort()).toEqual(["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"]);
    expect(b.byPurpose.reduce((s: number, p: { costUsd: number }) => s + p.costUsd, 0)).toBeCloseTo(0.04, 10);
  });

  it("a run with no exchange falls back to completed calls; an unknown run is 404", async () => {
    const legacy = await get("/api/runs/r4/cost-breakdown");
    expect(legacy.source).toBe("completed");
    expect(legacy.byPurpose.map((p: { key: string }) => p.key)).toEqual([UNATTRIBUTED_PURPOSE]);
    expect(legacy.totals).toMatchObject({ tokensIn: 800, tokensOut: 200 });
    const res = await app().handle(new Request("http://localhost/api/runs/nope/cost-breakdown"));
    expect(res.status).toBe(404);
  });
});
