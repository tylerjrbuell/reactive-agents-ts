import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { autonomicsRouter } from "../api/autonomics.js";
import { triggersRouter } from "../api/triggers.js";
import { reflexesRouter } from "../api/reflexes.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import { recordTriggerFiring } from "../services/triggers.js";
import { Effect } from "effect";

function makeStubGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
  };
}

describe("Item 218 — 2-Entity Autonomics + Reflexes API Consolidation", () => {
  let db: Database;
  let app: { handle: (req: Request) => Promise<Response> | Response };

  beforeAll(() => {
    db = new Database(":memory:");
    applySchema(db);
    const gateway = makeStubGateway();
    app = new Elysia()
      .use(autonomicsRouter(db, gateway, { db }))
      .use(triggersRouter(db, { db }))
      .use(reflexesRouter(db, { db }));
  });

  afterAll(() => {
    db.close();
  });

  it("creates an Autonomic without schedule/trigger/defaultPrompt while persisting memory & daily budget", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/autonomics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "research-scout",
          name: "Research Scout",
          description: "Tracks AI papers and summarizes breakthroughs",
          systemPrompt: "You are a disciplined research analyst.",
          provider: "anthropic",
          model: "claude-sonnet-4-20250514",
          toolPosture: "read-only",
          memory: { enabled: true, pinnedCore: true, autoTidy: false },
          budget: { costLimit: 0.5, dailyCostLimit: 5.0 },
        }),
      }),
    );
    expect(res.status).toBe(201);
    const data = (await res.json()) as {
      autonomic: {
        id: string;
        schedule: string | null;
        memory?: { enabled: boolean; pinnedCore: boolean; autoTidy: boolean };
        budget?: { costLimit?: number; dailyCostLimit?: number } | null;
      };
    };
    expect(data.autonomic.id).toBe("research-scout");
    expect(data.autonomic.schedule).toBeNull();
    expect(data.autonomic.memory).toEqual({ enabled: true, pinnedCore: true, autoTidy: false });
    expect(data.autonomic.budget).toEqual({ costLimit: 0.5, dailyCostLimit: 5.0 });
  });

  it("idempotently projects legacy Autonomic schedule + prompt into an attached Reflex", async () => {
    createGatewayAgent(
      db,
      "legacy-bot",
      "Legacy Bot",
      JSON.stringify({
        provider: "anthropic",
        prompt: "Check overnight alerts and report anomalies.",
        autonomic: {
          manifest: { schemaVersion: 1, id: "legacy-bot", name: "Legacy Bot" },
          trigger: { mode: "schedule", schedule: "*/15 * * * *" },
        },
      }),
      "*/15 * * * *",
      "gateway",
    );

    const first = await app.handle(new Request("http://localhost/api/reflexes?autonomicId=legacy-bot"));
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { reflexes: Array<{ id: string; kind: string; promptTemplate: string; nextRunAt: number | null }> };
    expect(firstJson.reflexes.length).toBe(1);
    expect(firstJson.reflexes[0]!.id).toBe("legacy-bot-primary");
    expect(firstJson.reflexes[0]!.kind).toBe("schedule");
    expect(firstJson.reflexes[0]!.promptTemplate).toBe("Check overnight alerts and report anomalies.");
    expect(typeof firstJson.reflexes[0]!.nextRunAt).toBe("number");

    // Second read is idempotent (no duplicate Reflex rows)
    const second = await app.handle(new Request("http://localhost/api/reflexes?autonomicId=legacy-bot"));
    const secondJson = (await second.json()) as { reflexes: Array<{ id: string }> };
    expect(secondJson.reflexes.length).toBe(1);
  });

  it("creates via /api/reflexes with rich Reflex fields, stays in sync with /api/triggers, and runs 0-token test-fire", async () => {
    const createRes = await app.handle(
      new Request("http://localhost/api/reflexes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          autonomicId: "research-scout",
          title: "Morning digest",
          prompt: "Summarize overnight arXiv preprints matching @tools.",
          kind: "schedule",
          config: { cron: "0 9 * * 1-5" },
          runContext: "home-chat",
          modelOverride: { provider: "openai", model: "gpt-4o-mini" },
          delivery: { target: "silent-unless-alert", letAutonomicReact: true },
          guardrails: { precheckEnabled: true, coalesceWindowMs: 30000, maxConsecutiveFailures: 4 },
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      reflex: {
        id: string;
        name: string;
        promptTemplate: string;
        config: {
          runContext?: string;
          modelOverride?: { provider?: string; model?: string } | null;
          delivery?: { target: string; letAutonomicReact: boolean };
        };
        flowControl: {
          precheckEnabled?: boolean;
          coalesceWindowMs?: number;
          maxConsecutiveFailures?: number;
        };
        nextRunAt: number | null;
      };
    };

    expect(created.reflex.name).toBe("Morning digest");
    expect(created.reflex.promptTemplate).toBe("Summarize overnight arXiv preprints matching @tools.");
    expect(created.reflex.config.runContext).toBe("home-chat");
    expect(created.reflex.config.modelOverride).toEqual({ provider: "openai", model: "gpt-4o-mini" });
    expect(created.reflex.config.delivery).toEqual({ target: "silent-unless-alert", letAutonomicReact: true });
    expect(created.reflex.flowControl.precheckEnabled).toBe(true);
    expect(created.reflex.flowControl.coalesceWindowMs).toBe(30000);
    expect(created.reflex.flowControl.maxConsecutiveFailures).toBe(4);
    expect(typeof created.reflex.nextRunAt).toBe("number");

    // Visible via /api/triggers (single source of truth)
    const trigRes = await app.handle(new Request(`http://localhost/api/triggers/${created.reflex.id}`));
    expect(trigRes.status).toBe(200);
    const trigData = (await trigRes.json()) as { trigger: { id: string; name: string } };
    expect(trigData.trigger.id).toBe(created.reflex.id);
    expect(trigData.trigger.name).toBe("Morning digest");

    // 0-token test-fire via /api/reflexes/:id/test-fire
    const fireRes = await app.handle(
      new Request(`http://localhost/api/reflexes/${created.reflex.id}/test-fire`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(fireRes.status).toBe(200);
    const fireData = (await fireRes.json()) as { ok: boolean; dryRun: boolean; tokensUsed: number; outcome: string };
    expect(fireData.ok).toBe(true);
    expect(fireData.dryRun).toBe(true);
    expect(fireData.tokensUsed).toBe(0);
    expect(fireData.outcome).toBe("matched");

    // Glass-box telemetry: suppressedCount, lastVerdict, lastCostUsd
    db.prepare(
      `INSERT INTO cortex_runs (run_id, agent_id, started_at, status, cost_usd)
       VALUES (?, ?, ?, 'completed', ?)`,
    ).run("run-cost-1", "research-scout", Date.now(), 0.0123);

    const baseTs = Date.now();
    await Effect.runPromise(
      recordTriggerFiring(db, {
        triggerId: created.reflex.id,
        autonomicId: "research-scout",
        outcome: "matched",
        reason: "Schedule matched",
        runId: "run-cost-1",
        createdAt: baseTs - 1000,
      }),
    );
    await Effect.runPromise(
      recordTriggerFiring(db, {
        triggerId: created.reflex.id,
        autonomicId: "research-scout",
        outcome: "suppressed",
        reason: "0-token precheck suppressed",
        createdAt: baseTs,
      }),
    );

    const getRes = await app.handle(new Request(`http://localhost/api/reflexes/${created.reflex.id}`));
    const getJson = (await getRes.json()) as {
      reflex: { suppressedCount: number; lastVerdict: string | null; lastCostUsd: number | null };
    };
    expect(getJson.reflex.suppressedCount).toBe(1);
    expect(getJson.reflex.lastVerdict).toBe("suppressed");
    expect(getJson.reflex.lastCostUsd).toBeCloseTo(0.0123, 5);
  });
});
