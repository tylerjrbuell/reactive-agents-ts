// Run: bun run repo test apps/cortex/server/tests/bot-ask-user-durable.test.ts
//
// Issue #644: A bot with "Ask me questions" (rawConfig.userInteraction = true)
// under durable runs must keep its question answerable instead of disposing its
// agent, reporting the run completed, and incrementing run_count early.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { ReactiveAgent } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import * as buildAgentMod from "../services/build-cortex-agent.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestServiceLive } from "../services/ingest-service.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService, CortexRunnerServiceLive } from "../services/runner-service.js";
import type { RunId } from "../types.js";
import { durableApprovals } from "../services/durable-approvals.js";
import { GatewayProcessManager, type GatewayRunCompletedOutcome } from "../services/gateway-process-manager.js";

const until = async <T>(read: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = await read();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("Issue #644 — bot 'Ask me questions' under durable runs", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const e of durableApprovals.list()) {
      await durableApprovals.finalize(e.durableRunId);
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("keeps the question listed and answerable, defers completion notice and run_count until answered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-bot-ask-644-"));
    dirs.push(dir);
    const db = new Database(":memory:");
    applySchema(db);

    const ingestLayer = CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive));
    const runnerLayer = CortexRunnerServiceLive.pipe(
      Layer.provide(Layer.merge(CortexStoreServiceLive(db), ingestLayer)),
    );
    const runner = await Effect.runPromise(CortexRunnerService.pipe(Effect.provide(runnerLayer)));
    const gpm = new GatewayProcessManager(db, ingestLayer);

    const botId = "bot-ask-644";
    createGatewayAgent(
      db,
      botId,
      "Asking Bot",
      JSON.stringify({
        prompt: "Ask which region to deploy to, then finish.",
        provider: "test",
        model: "test-model",
        strategy: "reactive",
        maxIterations: 6,
        durableRuns: { enabled: true, dir: join(dir, "durable") },
        rawConfig: { userInteraction: true },
      }),
      null,
    );

    const disposed: string[] = [];
    const realDispose = ReactiveAgent.prototype.dispose;
    const disposeSpy = spyOn(ReactiveAgent.prototype, "dispose").mockImplementation(function (this: ReactiveAgent) {
      disposed.push(this.agentId);
      return realDispose.call(this);
    });

    const realBuild = buildAgentMod.buildCortexAgent;
    const buildSpy = spyOn(buildAgentMod, "buildCortexAgent").mockImplementation((params) =>
      realBuild({
        ...params,
        testScenario: [
          {
            toolCall: {
              name: "request_user_input",
              args: { kind: "choice", prompt: "Which region?", schema: { options: ["us-east", "eu-west"] } },
            },
          },
          { match: "us-east", text: "FINAL ANSWER: deployed to us-east" },
          { text: "FINAL ANSWER: fallback" },
        ],
      }),
    );

    const outcomes: GatewayRunCompletedOutcome[] = [];
    const runCountOf = () =>
      (db.prepare("SELECT run_count FROM cortex_agents WHERE agent_id = ?").get(botId) as { run_count: number }).run_count;

    try {
      const started = await gpm.fireTrigger(botId, "", {}, {
        onRunCompleted: (outcome) => {
          outcomes.push(outcome);
        },
      });
      expect("error" in started).toBe(false);
      if ("error" in started) return;

      // Wait until the bot reaches its question pause (or fails to keep it).
      const pending = await until(async () => {
        const rows = await Effect.runPromise(runner.listPendingInteractions());
        return rows.find((r) => r.prompt === "Which region?");
      }, "bot question to appear in pending interactions");

      // While waiting on the user's answer: agent is NOT disposed, completion notice NOT sent, run_count NOT incremented.
      await new Promise((r) => setTimeout(r, 150));
      expect(disposed).not.toContain(botId);
      expect(outcomes).toHaveLength(0);
      expect(runCountOf()).toBe(0);

      // Answer the bot's question through the shared Cortex runner rail.
      const resumed = await Effect.runPromise(
        runner.respondToInteraction(pending.runId as RunId, pending.interactionId, "us-east"),
      );
      expect(resumed.success).toBe(true);
      expect(resumed.output).toContain("us-east");

      // After answering: completion notice fires once, run_count increments once, question clears, agent disposes.
      await until(() => (outcomes.length > 0 ? true : undefined), "bot completion notice after answer");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        runId: started.runId,
        agentId: botId,
        status: "completed",
      });
      expect(outcomes[0]?.output).toContain("us-east");
      expect(runCountOf()).toBe(1);
      expect(await Effect.runPromise(runner.listPendingInteractions())).toEqual([]);
      await until(() => (disposed.includes(botId) ? true : undefined), "bot agent disposal");
    } finally {
      buildSpy.mockRestore();
      disposeSpy.mockRestore();
      gpm.destroy();
      db.close();
    }
  }, 30_000);
});
