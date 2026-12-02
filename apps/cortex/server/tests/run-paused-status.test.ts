import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { Database } from "bun:sqlite";
import type { AgentEvent } from "@reactive-agents/core";
import { CortexIngestService, CortexIngestServiceLive } from "../services/ingest-service.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { applySchema } from "../db/schema.js";
import { recomputeRunStats } from "../db/queries.js";

const setup = () => {
  const db = new Database(":memory:");
  applySchema(db);
  const layer = CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive));
  const send = (runId: string, event: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* CortexIngestService;
        yield* svc.handleEvent("a", runId, { v: 1, agentId: "a", runId, event: event as unknown as AgentEvent });
      }).pipe(Effect.provide(layer)),
    );
  const status = (runId: string) => (db.prepare("SELECT status, completed_at FROM cortex_runs WHERE run_id = ?").get(runId) as { status: string; completed_at: number | null });
  return { db, send, status };
};

const started = { _tag: "AgentStarted", taskId: "t", agentId: "a", provider: "ollama", model: "m" };
const pausedInteraction = { _tag: "RunPaused", taskId: "t", agentId: "a", gate: "interaction", interactionKind: "form", iteration: 2, durationMs: 5, timestamp: 1 };

describe("a run held at a human gate is not live", () => {
  it("RunPaused (interaction) stores awaiting-interaction and does not end the run", async () => {
    const { send, status } = setup();
    await send("r1", started);
    expect(status("r1").status).toBe("live");
    await send("r1", pausedInteraction);
    expect(status("r1")).toEqual({ status: "awaiting-interaction", completed_at: null });
  });

  it("RunPaused (approval) stores awaiting-approval", async () => {
    const { send, status } = setup();
    await send("r2", started);
    await send("r2", { ...pausedInteraction, gate: "approval", toolName: "shell-execute", interactionKind: undefined });
    expect(status("r2").status).toBe("awaiting-approval");
  });

  it("the resumed segment makes it live again, and its end settles it", async () => {
    const { send, status } = setup();
    await send("r3", started);
    await send("r3", pausedInteraction);
    await send("r3", { _tag: "ReasoningIterationProgress", taskId: "t", iteration: 3, maxIterations: 10 });
    expect(status("r3").status).toBe("live");
    await send("r3", { _tag: "AgentCompleted", taskId: "t", agentId: "a", success: true, totalTokens: 1, durationMs: 1 });
    expect(status("r3").status).toBe("completed");
  });

  it("progress on a live run never reopens an ended one", async () => {
    const { send, status } = setup();
    await send("r4", started);
    await send("r4", { _tag: "AgentCompleted", taskId: "t", agentId: "a", success: true, totalTokens: 1, durationMs: 1 });
    await send("r4", { _tag: "ReasoningIterationProgress", taskId: "t", iteration: 4, maxIterations: 10 });
    expect(status("r4").status).toBe("completed");
  });

  it("recomputeRunStats folds RunPaused the same way", async () => {
    const { db, send, status } = setup();
    await send("r5", started);
    await send("r5", pausedInteraction);
    db.prepare("UPDATE cortex_runs SET status = 'live' WHERE run_id = 'r5'").run();
    expect(recomputeRunStats(db, "r5")).toBe(true);
    expect(status("r5").status).toBe("awaiting-interaction");
  });
});
