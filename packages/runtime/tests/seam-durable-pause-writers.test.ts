/**
 * Seam pin: the `run()` path (durable-resume) and the stream path (execute-stream)
 * persist a paused run through the SAME writers, so both leave identical rows.
 */
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStoreLive, RunStoreService } from "../src/services/run-store.js";
import { persistApprovalPauseAt, persistInteractionPauseAt } from "../src/engine/durable-resume.js";
import { persistApprovalPause, persistInteractionPause } from "../src/engine/execute-stream.js";

const gate = { gateId: "g1", toolName: "docker", args: { image: "x" } };
const interaction = { interactionId: "i1", kind: "form", prompt: "which?", schemaJson: '{"type":"object"}' };

const readRows = (dbPath: string, runId: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      const run = yield* store.getRun(runId);
      const approval = yield* store.getPendingApproval(runId);
      const pendingInteraction = yield* store.getPendingInteraction(runId);
      return {
        status: run?.status,
        approval: approval && {
          gateId: approval.gateId,
          toolName: approval.toolName,
          argsJson: approval.argsJson,
        },
        interaction: pendingInteraction && {
          interactionId: pendingInteraction.interactionId,
          kind: pendingInteraction.kind,
          prompt: pendingInteraction.prompt,
          schemaJson: pendingInteraction.schemaJson,
        },
      };
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );

const seed = (dbPath: string, runId: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      yield* store.createRun({ runId, agentId: "a", task: "t", configHash: "h" });
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );

describe("seam: durable pause single writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "pause-writers-"));
  const db = (n: string) => join(dir, `${n}.db`);

  it("approval pause: run() path and stream path write identical rows", async () => {
    await seed(db("a1"), "r");
    await seed(db("a2"), "r");
    await Effect.runPromise(persistApprovalPauseAt({ dbPath: db("a1"), runId: "r", gate }));
    await Effect.runPromise(
      persistApprovalPause({ runStoreLayer: RunStoreLive(db("a2")), runId: "r", gate }),
    );
    const viaRun = await readRows(db("a1"), "r");
    const viaStream = await readRows(db("a2"), "r");
    expect(viaRun).toEqual(viaStream);
    expect(viaRun.status).toBe("awaiting-approval");
    expect(viaRun.approval).toEqual({ gateId: "g1", toolName: "docker", argsJson: '{"image":"x"}' });
  });

  it("interaction pause: run() path and stream path write identical rows", async () => {
    await seed(db("i1"), "r");
    await seed(db("i2"), "r");
    await Effect.runPromise(persistInteractionPauseAt({ dbPath: db("i1"), runId: "r", interaction }));
    await Effect.runPromise(
      persistInteractionPause({ runStoreLayer: RunStoreLive(db("i2")), runId: "r", interaction }),
    );
    const viaRun = await readRows(db("i1"), "r");
    const viaStream = await readRows(db("i2"), "r");
    expect(viaRun).toEqual(viaStream);
    expect(viaRun.status).toBe("awaiting-interaction");
    expect(viaRun.interaction).toEqual(interaction);
  });

  it("cleanup", () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
