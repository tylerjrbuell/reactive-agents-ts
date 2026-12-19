import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import { botInboxRouter } from "../api/bot-inbox.js";
import {
  clampSimulateMaxSamples,
  simulateBotInboxTriggers,
} from "../services/bot-inbox-simulate.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

afterAll(() => {
  rmTmpDirs();
});

async function seedStimuliLedger(baseDir: string, agentDirName: string): Promise<string> {
  const dir = join(baseDir, agentDirName);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "runs.db");
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      yield* store.recordStimulusEvaluated({
        evaluationId: "ev-1",
        ruleId: "rule-pr-alert",
        entityKey: "pr-1",
        stateHash: "h1",
        outcome: "fired",
        reason: "new PR opened",
        timestamp: 1_000,
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "ev-2",
        ruleId: "rule-pr-alert",
        entityKey: "pr-1",
        stateHash: "h1",
        outcome: "deduped",
        reason: "duplicate within TTL",
        timestamp: 2_000,
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "ev-3",
        ruleId: "rule-pr-alert",
        entityKey: "pr-2",
        stateHash: "h2",
        outcome: "edge_suppressed",
        reason: "state unchanged",
        timestamp: 3_000,
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "ev-4",
        ruleId: "rule-nightly",
        entityKey: "cron",
        stateHash: "h3",
        outcome: "fired",
        reason: "scheduled tick",
        timestamp: 4_000,
      });
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );
  return dbPath;
}

describe("simulateBotInboxTriggers", () => {
  test("clamps maxSamples into [1, 20]", () => {
    expect(clampSimulateMaxSamples(undefined)).toBe(5);
    expect(clampSimulateMaxSamples(0)).toBe(5);
    expect(clampSimulateMaxSamples(-3)).toBe(5);
    expect(clampSimulateMaxSamples(3.9)).toBe(3);
    expect(clampSimulateMaxSamples(50)).toBe(20);
  });

  test("returns zero counts for empty history", async () => {
    const emptyBase = tmpDir("bot-inbox-sim-empty-");
    const result = await Effect.runPromise(
      simulateBotInboxTriggers({}, { runsBaseDir: emptyBase, env: {}, home: emptyBase }),
    );
    expect(result.readOnly).toBe(true);
    expect(result.eventCount).toBe(0);
    expect(result.simulation.totalEvaluated).toBe(0);
    expect(result.simulation.wouldFire).toBe(0);
    expect(result.simulation.deduped).toBe(0);
    expect(result.warnings).toHaveLength(0);
  });

  test("replays recorded stimuli and filters by ruleId and since", async () => {
    const base = tmpDir("bot-inbox-sim-");
    await seedStimuliLedger(base, "agent-a");

    const all = await Effect.runPromise(
      simulateBotInboxTriggers({}, { runsBaseDir: base, env: {}, home: base }),
    );
    expect(all.eventCount).toBe(4);
    expect(all.simulation.totalEvaluated).toBe(4);
    expect(all.simulation.wouldFire).toBe(2);
    expect(all.simulation.deduped).toBe(1);
    expect(all.simulation.edgeSuppressed).toBe(1);

    const byRule = await Effect.runPromise(
      simulateBotInboxTriggers({ ruleId: "rule-pr-alert" }, { runsBaseDir: base, env: {}, home: base }),
    );
    expect(byRule.ruleId).toBe("rule-pr-alert");
    expect(byRule.eventCount).toBe(3);
    expect(byRule.simulation.wouldFire).toBe(1);
    expect(byRule.simulation.deduped).toBe(1);
    expect(byRule.simulation.edgeSuppressed).toBe(1);

    const bySince = await Effect.runPromise(
      simulateBotInboxTriggers({ since: 3_000 }, { runsBaseDir: base, env: {}, home: base }),
    );
    expect(bySince.since).toBe(3_000);
    expect(bySince.eventCount).toBe(2);
    expect(bySince.simulation.wouldFire).toBe(1);
    expect(bySince.simulation.edgeSuppressed).toBe(1);
  });

  test("POST /api/bot-inbox/triggers/simulate validates input and returns simulation", async () => {
    const base = tmpDir("bot-inbox-sim-route-");
    await seedStimuliLedger(base, "agent-a");
    const app = botInboxRouter({ runsBaseDir: base, env: {}, home: base });

    const okRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/triggers/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ruleId: "rule-nightly" }),
      }),
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      readonly readOnly: boolean;
      readonly eventCount: number;
      readonly simulation: { readonly wouldFire: number; readonly totalEvaluated: number };
    };
    expect(body.readOnly).toBe(true);
    expect(body.eventCount).toBe(1);
    expect(body.simulation.totalEvaluated).toBe(1);
    expect(body.simulation.wouldFire).toBe(1);

    const badRule = await app.handle(
      new Request("http://localhost/api/bot-inbox/triggers/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ruleId: 123 }),
      }),
    );
    expect(badRule.status).toBe(400);

    const badSince = await app.handle(
      new Request("http://localhost/api/bot-inbox/triggers/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ since: -10 }),
      }),
    );
    expect(badSince.status).toBe(400);

    const badSamples = await app.handle(
      new Request("http://localhost/api/bot-inbox/triggers/simulate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxSamples: 0 }),
      }),
    );
    expect(badSamples.status).toBe(400);
  });
});
