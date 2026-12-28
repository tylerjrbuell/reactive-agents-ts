/**
 * run-store-contract.ts — the reusable RunStore conformance suite.
 *
 * `runRunStoreContract(name, makeLayer)` registers a `bun:test` suite that any
 * RunStore backend must pass: the SQLite store, the in-memory store, and
 * external adapters (Postgres, Redis). Import it from
 * `@reactive-agents/runtime/testing`; it is not part of the package's main
 * entry because it imports `bun:test`.
 *
 * `makeLayer` is called once per test and must return a layer over an EMPTY
 * store, so tests never see each other's rows. Assertions avoid depending on
 * the order of rows written in the same millisecond; the tests that check
 * ordering pause between writes.
 */
import { describe, expect, it } from "bun:test";
import { Effect, type Layer } from "effect";
import { RunStoreService, type RunStore } from "../services/run-store.js";
import type { RunOrigin } from "@reactive-agents/core";
import type { ToolPosture } from "../chat/todo-seed.js";
import { makeWaitService } from "../services/wait-service.js";

const STOP = { reason: "loop_detected:web-search", toolsDone: [{ tool: "web-search", calls: 3 }], unfinished: ["Summarize"], iteration: 4 };

/** Let the clock advance so rows written after this sort strictly later. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

const newRun = (runId: string, extra: { userId?: string; forkedFrom?: string; forkedAtIteration?: number; continuedFrom?: string; workspace?: string; toolPosture?: ToolPosture; origin?: RunOrigin } = {}) => ({
  runId,
  agentId: "agent-1",
  task: `task of ${runId}`,
  configHash: "hash-1",
  ...extra,
});

/**
 * Register the RunStore contract suite for one backend.
 *
 * @param name - Backend label shown in the suite title (e.g. `"sqlite"`).
 * @param makeLayer - Builds a layer over a fresh, empty store; called once per test.
 *
 * @example
 * ```typescript
 * runRunStoreContract("in-memory", () => InMemoryRunStoreLive);
 * ```
 */
export function runRunStoreContract(name: string, makeLayer: () => Layer.Layer<RunStoreService>): void {
  /** Run `body` against a fresh store. */
  const withStore = <A, E>(body: (store: RunStore) => Effect.Effect<A, E>): Promise<A> =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* body(yield* RunStoreService);
      }).pipe(Effect.provide(makeLayer())),
    );

  describe(`RunStore contract: ${name}`, () => {
    describe("runs", () => {
      it("round-trips a created run and reads a missing id as undefined", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1", { userId: "u1", workspace: "/tmp/ws", toolPosture: "edits-only", origin: "gateway" }));
            const run = yield* s.getRun("r1");
            expect(run).toMatchObject({ runId: "r1", agentId: "agent-1", task: "task of r1", status: "running", configHash: "hash-1", userId: "u1", workspace: "/tmp/ws", toolPosture: "edits-only", origin: "gateway" });
            expect(run?.updatedAt).toBeGreaterThan(0);
            expect(run?.resumable).toBeUndefined();
            expect(yield* s.getRun("missing")).toBeUndefined();
          }),
        ));

      it("setStatus changes status; an unknown run is a no-op", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            yield* s.setStatus("r1", "completed");
            yield* s.setStatus("ghost", "failed");
            expect((yield* s.getRun("r1"))?.status).toBe("completed");
            expect(yield* s.getRun("ghost")).toBeUndefined();
          }),
        ));

      it("listRuns filters by status and user, newest update first", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("a", { userId: "u1" }));
            yield* Effect.promise(tick);
            yield* s.createRun(newRun("b", { userId: "u2" }));
            yield* Effect.promise(tick);
            yield* s.createRun(newRun("c", { userId: "u1" }));
            yield* s.setStatus("c", "failed");
            expect((yield* s.listRuns()).map((r) => r.runId)).toEqual(["c", "b", "a"]);
            expect((yield* s.listRuns({ status: "failed" })).map((r) => r.runId)).toEqual(["c"]);
            expect((yield* s.listRuns({ userId: "u1" })).map((r) => r.runId)).toEqual(["c", "a"]);
            expect(yield* s.listRuns({ status: "running", userId: "u2" })).toHaveLength(1);
            expect(yield* s.listRuns({ status: "paused" })).toEqual([]);
          }),
        ));

      it("records fork and continuation lineage", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("child", { forkedFrom: "parent", forkedAtIteration: 3 }));
            yield* s.createRun(newRun("next", { continuedFrom: "child" }));
            expect(yield* s.getRun("child")).toMatchObject({ forkedFrom: "parent", forkedAtIteration: 3 });
            expect((yield* s.getRun("child"))?.continuedFrom).toBeUndefined();
            expect((yield* s.getRun("next"))?.continuedFrom).toBe("child");
          }),
        ));

      it("createRun on an existing id resets status and stop summary but keeps checkpoints", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            yield* s.putCheckpoint("r1", 1, '{"i":1}');
            yield* s.setStop("r1", { ...STOP, kind: "error" });
            yield* s.setStatus("r1", "failed");
            yield* s.createRun(newRun("r1"));
            const run = yield* s.getRun("r1");
            expect(run?.status).toBe("running");
            expect(run?.stop).toBeUndefined();
            expect((yield* s.latestCheckpoint("r1"))?.iteration).toBe(1);
            expect(yield* s.listRuns()).toHaveLength(1);
          }),
        ));

      it("isolates runs from each other", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("a"));
            yield* s.createRun(newRun("b"));
            yield* s.putCheckpoint("a", 1, "{}");
            yield* s.putApproval({ runId: "a", gateId: "g", toolName: "t", argsJson: "{}" });
            yield* s.appendRunEvent("a", 1, "{}");
            yield* s.putInteraction({ runId: "a", interactionId: "i", kind: "text", schemaJson: "{}", prompt: "p" });
            yield* s.putToolEffect({ runId: "a", effectId: "e", toolName: "t", toolCallId: "c", iteration: 1, argsJson: "{}" });
            expect(yield* s.latestCheckpoint("b")).toBeUndefined();
            expect(yield* s.getPendingApproval("b")).toBeUndefined();
            expect(yield* s.listRunEvents("b")).toEqual([]);
            expect(yield* s.getPendingInteraction("b")).toBeUndefined();
            expect(yield* s.listToolEffects("b")).toEqual([]);
            expect(yield* s.nextEventSeq("b")).toBe(1);
          }),
        ));
    });

    describe("resumable", () => {
      it("a running run with a checkpoint is resumable; completed and awaiting rails are not", () =>
        withStore((s) =>
          Effect.gen(function* () {
            for (const id of ["none", "live", "done", "approval", "ask", "stopped", "paused"]) yield* s.createRun(newRun(id));
            yield* s.putCheckpoint("live", 1, "{}");
            for (const [id, status] of [["done", "completed"], ["approval", "awaiting-approval"], ["ask", "awaiting-interaction"], ["stopped", "stopped"], ["paused", "paused"]] as const) {
              yield* s.putCheckpoint(id, 1, "{}");
              yield* s.setStatus(id, status);
            }
            const resumable = (id: string) => s.getRun(id).pipe(Effect.map((r) => r?.resumable === true));
            expect(yield* resumable("none")).toBe(false);
            expect(yield* resumable("live")).toBe(true);
            expect(yield* resumable("done")).toBe(false);
            expect(yield* resumable("approval")).toBe(false);
            expect(yield* resumable("ask")).toBe(false);
            expect(yield* resumable("stopped")).toBe(true);
            expect(yield* resumable("paused")).toBe(true);
          }),
        ));

      it("setStop records a stop summary and makes the run resumable without a checkpoint", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            yield* s.setStop("r1", { ...STOP, kind: "budget" });
            const run = yield* s.getRun("r1");
            expect(run?.stop).toEqual({ ...STOP, kind: "budget" });
            expect(run?.loopStop).toBeUndefined();
            expect(run?.resumable).toBe(true);
          }),
        ));

      it("setLoopStop defaults the kind to loop and exposes loopStop", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            yield* s.setLoopStop("r1", STOP);
            const run = yield* s.getRun("r1");
            expect(run?.stop?.kind).toBe("loop");
            expect(run?.loopStop?.reason).toBe(STOP.reason);
            expect(run?.resumable).toBe(true);
          }),
        ));
    });

    describe("checkpoints", () => {
      it("returns the highest iteration as latest and upserts per iteration", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            expect(yield* s.latestCheckpoint("r1")).toBeUndefined();
            yield* s.putCheckpoint("r1", 4, '{"v":4}');
            yield* s.putCheckpoint("r1", 2, '{"v":2}');
            yield* s.putCheckpoint("r1", 4, '{"v":"4b"}');
            const latest = yield* s.latestCheckpoint("r1");
            expect(latest).toMatchObject({ iteration: 4, stateJson: '{"v":"4b"}' });
            expect(latest?.createdAt).toBeGreaterThan(0);
          }),
        ));

      it("checkpointAt returns the highest checkpoint at or below the iteration", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            for (const i of [2, 4, 6]) yield* s.putCheckpoint("r1", i, `{"v":${i}}`);
            expect((yield* s.checkpointAt("r1", 5))?.iteration).toBe(4);
            expect((yield* s.checkpointAt("r1", 4))?.iteration).toBe(4);
            expect((yield* s.checkpointAt("r1", 99))?.iteration).toBe(6);
            expect(yield* s.checkpointAt("r1", 1)).toBeUndefined();
            expect(yield* s.checkpointAt("nope", 9)).toBeUndefined();
          }),
        ));
    });

    describe("approvals", () => {
      it("holds one pending approval and settles it once", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            expect(yield* s.getPendingApproval("r1")).toBeUndefined();
            yield* s.putApproval({ runId: "r1", gateId: "g1", toolName: "shell", argsJson: '{"cmd":"ls"}' });
            expect(yield* s.getPendingApproval("r1")).toMatchObject({ gateId: "g1", toolName: "shell", argsJson: '{"cmd":"ls"}', status: "pending" });
            expect(yield* s.decideApproval("r1", "other", "approved")).toBe(false);
            expect(yield* s.decideApproval("r1", "g1", "denied", "too risky")).toBe(true);
            expect(yield* s.decideApproval("r1", "g1", "approved")).toBe(false);
            expect(yield* s.getPendingApproval("r1")).toBeUndefined();
          }),
        ));

      it("holds one pending interaction and answers it once", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            yield* s.putInteraction({ runId: "r1", interactionId: "i1", kind: "text", schemaJson: '{"type":"string"}', prompt: "Name?" });
            expect(yield* s.getPendingInteraction("r1")).toMatchObject({ interactionId: "i1", kind: "text", prompt: "Name?", status: "pending" });
            expect(yield* s.decideInteraction("r1", "nope", '"x"')).toBe(false);
            expect(yield* s.decideInteraction("r1", "i1", '"Ada"')).toBe(true);
            expect(yield* s.decideInteraction("r1", "i1", '"Bob"')).toBe(false);
            expect(yield* s.getPendingInteraction("r1")).toBeUndefined();
          }),
        ));
    });

    describe("event journal", () => {
      it("orders events by seq, resumes after a cursor and numbers the next seq", () =>
        withStore((s) =>
          Effect.gen(function* () {
            expect(yield* s.nextEventSeq("r1")).toBe(1);
            yield* s.appendRunEvent("r1", 2, '{"n":2}');
            yield* s.appendRunEvent("r1", 1, '{"n":1}');
            yield* s.appendRunEvent("r1", 3, '{"n":3}');
            expect((yield* s.listRunEvents("r1")).map((e) => e.seq)).toEqual([1, 2, 3]);
            expect((yield* s.listRunEvents("r1", 1)).map((e) => e.eventJson)).toEqual(['{"n":2}', '{"n":3}']);
            expect(yield* s.listRunEvents("r1", 3)).toEqual([]);
            expect(yield* s.nextEventSeq("r1")).toBe(4);
          }),
        ));
    });

    describe("tool effects", () => {
      const effect = (effectId: string, iteration: number) => ({ runId: "r1", effectId, toolName: "send-email", toolCallId: `call-${effectId}`, iteration, argsJson: '{"to":"x"}' });

      it("writes an executing row and settles it to each terminal status once", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.putToolEffect(effect("ok", 1));
            yield* s.putToolEffect(effect("bad", 2));
            yield* s.putToolEffect(effect("cut", 3));
            yield* s.putToolEffect(effect("open", 4));
            expect(yield* s.updateToolEffectOutcome({ runId: "r1", effectId: "ok", status: "succeeded", resultContent: "sent" })).toBe(true);
            expect(yield* s.updateToolEffectOutcome({ runId: "r1", effectId: "bad", status: "failed", errorText: "smtp down" })).toBe(true);
            expect(yield* s.updateToolEffectOutcome({ runId: "r1", effectId: "cut", status: "interrupted", interruptKind: "pause" })).toBe(true);
            const rows = yield* s.listToolEffects("r1");
            const by = (id: string) => rows.find((r) => r.effectId === id);
            expect(by("ok")).toMatchObject({ status: "succeeded", resultContent: "sent", toolName: "send-email", toolCallId: "call-ok", iteration: 1 });
            expect(by("ok")?.committedAt).toBeGreaterThan(0);
            expect(by("bad")).toMatchObject({ status: "failed", errorText: "smtp down" });
            expect(by("cut")).toMatchObject({ status: "interrupted", interruptKind: "pause" });
            expect(by("open")?.status).toBe("executing");
            expect(by("open")?.committedAt).toBeUndefined();
            expect(by("open")?.resultContent).toBeUndefined();
          }),
        ));

      it("updates only executing rows", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.putToolEffect(effect("a", 1));
            expect(yield* s.updateToolEffectOutcome({ runId: "r1", effectId: "a", status: "succeeded", resultContent: "first" })).toBe(true);
            expect(yield* s.updateToolEffectOutcome({ runId: "r1", effectId: "a", status: "failed", errorText: "late" })).toBe(false);
            expect(yield* s.updateToolEffectOutcome({ runId: "r1", effectId: "ghost", status: "succeeded" })).toBe(false);
            expect((yield* s.listToolEffects("r1"))[0]).toMatchObject({ status: "succeeded", resultContent: "first" });
          }),
        ));

      it("lists effects oldest first", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.putToolEffect(effect("first", 1));
            yield* Effect.promise(tick);
            yield* s.putToolEffect(effect("second", 2));
            expect((yield* s.listToolEffects("r1")).map((r) => r.effectId)).toEqual(["first", "second"]);
          }),
        ));
    });

    describe("prune", () => {
      /** Create a completed run with checkpoints at iterations 1 and 2 and one effect. */
      const finished = (s: RunStore, runId: string) =>
        Effect.gen(function* () {
          yield* s.createRun(newRun(runId));
          yield* s.putCheckpoint(runId, 1, "{}");
          yield* s.putCheckpoint(runId, 2, "{}");
          yield* s.putToolEffect({ runId, effectId: "e", toolName: "t", toolCallId: "c", iteration: 1, argsJson: "{}" });
          yield* s.setStatus(runId, "completed");
          yield* Effect.promise(tick);
        });

      it("keeps the newest keepCompleted completed runs and deletes the rest with their rows", () =>
        withStore((s) =>
          Effect.gen(function* () {
            for (const id of ["old", "mid", "new"]) yield* finished(s, id);
            const result = yield* s.prune({ keepCompleted: 2, maxAgeDays: 0 });
            expect(result).toEqual({ runsDeleted: 1, runsCompacted: 0 });
            expect(yield* s.getRun("old")).toBeUndefined();
            expect(yield* s.latestCheckpoint("old")).toBeUndefined();
            expect(yield* s.listToolEffects("old")).toEqual([]);
            expect(yield* s.getRun("mid")).toBeDefined();
            expect(yield* s.getRun("new")).toBeDefined();
            expect((yield* s.checkpointAt("mid", 1))?.iteration).toBe(1);
          }),
        ));

      it("never touches runs that are not completed", () =>
        withStore((s) =>
          Effect.gen(function* () {
            for (const [id, status] of [["live", "running"], ["stopped", "stopped"], ["failed", "failed"], ["asking", "awaiting-interaction"]] as const) {
              yield* s.createRun(newRun(id));
              yield* s.putCheckpoint(id, 1, "{}");
              yield* s.setStatus(id, status);
            }
            yield* finished(s, "done-1");
            yield* finished(s, "done-2");
            expect(yield* s.prune({ keepCompleted: 1, maxAgeDays: 0 })).toEqual({ runsDeleted: 1, runsCompacted: 0 });
            expect((yield* s.listRuns()).map((r) => r.runId).sort()).toEqual(["asking", "done-2", "failed", "live", "stopped"]);
            expect(yield* s.latestCheckpoint("live")).toBeDefined();
          }),
        ));

      it("compactCheckpoints keeps only the final checkpoint and drops effects of kept completed runs", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* finished(s, "done");
            expect(yield* s.prune({ keepCompleted: 0, maxAgeDays: 0, compactCheckpoints: true })).toEqual({ runsDeleted: 0, runsCompacted: 1 });
            expect(yield* s.checkpointAt("done", 1)).toBeUndefined();
            expect((yield* s.latestCheckpoint("done"))?.iteration).toBe(2);
            expect(yield* s.listToolEffects("done")).toEqual([]);
            expect(yield* s.prune({ keepCompleted: 0, maxAgeDays: 0, compactCheckpoints: true })).toEqual({ runsDeleted: 0, runsCompacted: 0 });
          }),
        ));

      it("by default compacts nothing", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* finished(s, "done");
            expect(yield* s.prune()).toEqual({ runsDeleted: 0, runsCompacted: 0 });
            expect((yield* s.checkpointAt("done", 1))?.iteration).toBe(1);
          }),
        ));
    });

    describe("ledger facts", () => {
      const item = { workItemId: "w1", agentId: "agent-1", title: "Ship it" };

      it("creates a work item at version 1 and rejects a duplicate id", () =>
        withStore((s) =>
          Effect.gen(function* () {
            const created = yield* s.createWorkItem(item);
            expect(created).toMatchObject({ workItemId: "w1", status: "planned", version: 1 });
            expect(yield* s.getWorkItem("w1")).toMatchObject({ title: "Ship it", version: 1 });
            expect(yield* s.getWorkItem("nope")).toBeUndefined();
            const dup = yield* Effect.flip(s.createWorkItem(item));
            expect(dup._tag).toBe("WorkItemAlreadyExistsError");
            const bad = yield* Effect.flip(s.createWorkItem({ ...item, workItemId: "w2", title: "  " }));
            expect(bad._tag).toBe("RunLedgerValidationError");
          }),
        ));

      it("transitions with optimistic concurrency and the state machine, appending history", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createWorkItem(item);
            const started = yield* s.transitionWorkItem({ workItemId: "w1", expectedVersion: 1, toStatus: "in_progress", actor: "bot" });
            expect(started).toMatchObject({ status: "in_progress", version: 2 });
            expect((yield* Effect.flip(s.transitionWorkItem({ workItemId: "w1", expectedVersion: 1, toStatus: "done" })))._tag).toBe("WorkItemVersionConflictError");
            expect((yield* Effect.flip(s.transitionWorkItem({ workItemId: "w1", expectedVersion: 2, toStatus: "planned" })))._tag).toBe("WorkItemInvalidTransitionError");
            expect((yield* Effect.flip(s.transitionWorkItem({ workItemId: "ghost", expectedVersion: 1, toStatus: "done" })))._tag).toBe("WorkItemNotFoundError");
            yield* s.transitionWorkItem({ workItemId: "w1", expectedVersion: 2, toStatus: "done", reason: "shipped" });
            const history = yield* s.listWorkItemTransitions("w1");
            expect(history.map((t) => [t.fromStatus, t.toStatus, t.version])).toEqual([[null, "planned", 1], ["planned", "in_progress", 2], ["in_progress", "done", 3]]);
            expect(history[2]?.reason).toBe("shipped");
            expect((yield* Effect.flip(s.transitionWorkItem({ workItemId: "w1", expectedVersion: 3, toStatus: "in_progress" })))._tag).toBe("WorkItemInvalidTransitionError");
          }),
        ));

      it("lists work items by filter", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createWorkItem({ ...item, workItemId: "a", runId: "r1" });
            yield* s.createWorkItem({ ...item, workItemId: "b", agentId: "agent-2" });
            yield* s.transitionWorkItem({ workItemId: "b", expectedVersion: 1, toStatus: "waiting" });
            expect((yield* s.listWorkItems()).map((w) => w.workItemId).sort()).toEqual(["a", "b"]);
            expect((yield* s.listWorkItems({ agentId: "agent-2" })).map((w) => w.workItemId)).toEqual(["b"]);
            expect((yield* s.listWorkItems({ status: "waiting" })).map((w) => w.workItemId)).toEqual(["b"]);
            expect((yield* s.listWorkItems({ runId: "r1" })).map((w) => w.workItemId)).toEqual(["a"]);
          }),
        ));

      it("allows one pending decision gate per work item and answers it idempotently", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createWorkItem(item);
            const gate = { gateId: "g1", workItemId: "w1", kind: "decision" as const, prompt: "Proceed?", options: ["yes", "no"] };
            expect((yield* Effect.flip(s.openDecisionGate({ ...gate, workItemId: "ghost" })))._tag).toBe("WorkItemNotFoundError");
            yield* s.openDecisionGate(gate);
            expect((yield* s.getActiveDecisionGate("w1"))?.gateId).toBe("g1");
            const clash = yield* Effect.flip(s.openDecisionGate({ ...gate, gateId: "g2" }));
            expect(clash).toMatchObject({ _tag: "DecisionGateConflictError", reason: "active-gate-exists", existingGateId: "g1" });
            expect(yield* Effect.flip(s.openDecisionGate(gate))).toMatchObject({ reason: "duplicate-gate-id" });

            const first = yield* s.answerDecisionGate({ gateId: "g1", answer: { pick: "yes", n: 1 }, decidedBy: "me" });
            expect(first.idempotent).toBe(false);
            expect(first.gate).toMatchObject({ status: "answered", decidedBy: "me" });
            const again = yield* s.answerDecisionGate({ gateId: "g1", answer: { n: 1, pick: "yes" } });
            expect(again.idempotent).toBe(true);
            expect(yield* Effect.flip(s.answerDecisionGate({ gateId: "g1", answer: { pick: "no" } }))).toMatchObject({ reason: "already-answered-differently" });
            expect(yield* s.getActiveDecisionGate("w1")).toBeUndefined();
            expect((yield* s.getDecisionGate("g1"))?.answer).toEqual({ pick: "yes", n: 1 });
            expect((yield* Effect.flip(s.answerDecisionGate({ gateId: "ghost" })))._tag).toBe("DecisionGateNotFoundError");
            expect(yield* Effect.flip(s.cancelDecisionGate("g1"))).toMatchObject({ reason: "already-answered" });
          }),
        ));

      it("cancels a pending gate idempotently and refuses to answer it", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createWorkItem(item);
            yield* s.openDecisionGate({ gateId: "g1", workItemId: "w1", kind: "decision", prompt: "Proceed?" });
            const cancelled = yield* s.cancelDecisionGate("g1", "obsolete");
            expect(cancelled).toMatchObject({ status: "cancelled", reason: "obsolete" });
            expect((yield* s.cancelDecisionGate("g1")).status).toBe("cancelled");
            expect(yield* Effect.flip(s.answerDecisionGate({ gateId: "g1", decision: "approved" }))).toMatchObject({ reason: "gate-cancelled" });
            expect((yield* s.listDecisionGates({ status: "cancelled" })).map((g) => g.gateId)).toEqual(["g1"]);
            expect(yield* s.listDecisionGates({ status: "pending" })).toEqual([]);
            yield* s.openDecisionGate({ gateId: "g2", workItemId: "w1", kind: "approval", prompt: "Again?" });
            expect((yield* s.listDecisionGates({ workItemId: "w1" })).map((g) => g.gateId)).toEqual(["g1", "g2"]);
          }),
        ));

      it("answering a gate settles the linked approval and interaction rows", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createRun(newRun("r1"));
            yield* s.createWorkItem({ ...item, runId: "r1" });
            yield* s.putApproval({ runId: "r1", gateId: "ap1", toolName: "shell", argsJson: "{}" });
            yield* s.openDecisionGate({ gateId: "g1", workItemId: "w1", kind: "approval", prompt: "Run it?", runId: "r1", approvalGateId: "ap1" });
            yield* s.answerDecisionGate({ gateId: "g1", decision: "approved", reason: "ok" });
            expect(yield* s.getPendingApproval("r1")).toBeUndefined();
            expect(yield* s.decideApproval("r1", "ap1", "denied")).toBe(false);

            yield* s.putInteraction({ runId: "r1", interactionId: "in1", kind: "text", schemaJson: "{}", prompt: "Name?" });
            yield* s.openDecisionGate({ gateId: "g2", workItemId: "w1", kind: "interaction", prompt: "Name?", runId: "r1", interactionId: "in1" });
            yield* s.answerDecisionGate({ gateId: "g2", answer: "Ada" });
            expect(yield* s.getPendingInteraction("r1")).toBeUndefined();
          }),
        ));

      it("records immutable stimulus facts and queries them in time order", () =>
        withStore((s) =>
          Effect.gen(function* () {
            const base = { ruleId: "rule-1", entityKey: "ent-1", stateHash: "h", reason: "because" };
            yield* s.recordStimulusEvaluated({ ...base, evaluationId: "e2", outcome: "deduped", timestamp: 200 });
            yield* s.recordStimulusEvaluated({ ...base, evaluationId: "e1", outcome: "fired", timestamp: 100, metadata: { k: 1 } });
            yield* s.recordStimulusEvaluated({ ...base, evaluationId: "e3", ruleId: "rule-2", outcome: "fired", timestamp: 300, runId: "r1" });
            const dup = yield* Effect.flip(s.recordStimulusEvaluated({ ...base, evaluationId: "e1", outcome: "fired" }));
            expect(dup._tag).toBe("RunLedgerValidationError");
            const ids = (f?: Parameters<RunStore["listStimulusEvaluations"]>[0]) => s.listStimulusEvaluations(f).pipe(Effect.map((rows) => rows.map((r) => r.evaluationId)));
            expect(yield* ids()).toEqual(["e1", "e2", "e3"]);
            expect(yield* ids({ ruleId: "rule-1" })).toEqual(["e1", "e2"]);
            expect(yield* ids({ outcome: "fired" })).toEqual(["e1", "e3"]);
            expect(yield* ids({ outcome: ["fired", "deduped"] })).toEqual(["e1", "e2", "e3"]);
            expect(yield* ids({ outcome: [] })).toEqual([]);
            expect(yield* ids({ since: 150, until: 250 })).toEqual(["e2"]);
            expect(yield* ids({ runId: "r1" })).toEqual(["e3"]);
            expect(yield* ids({ limit: 2 })).toEqual(["e1", "e2"]);
            expect(yield* ids({ limit: 0 })).toEqual([]);
            expect((yield* s.listStimulusEvaluations({ ruleId: "rule-1", outcome: "fired" }))[0]?.metadata).toEqual({ k: 1 });
          }),
        ));
    });

    describe("durable waits", () => {
      const wait = (waitId: string, dedupKey: string, extra: { runId?: string; eventName?: string } = {}) => ({
        waitId, dedupKey, eventName: extra.eventName ?? "email.reply", deadlineAt: 10_000, createdAt: 1_000,
        ...(extra.runId !== undefined ? { runId: extra.runId } : {}),
      });

      it("creates once per dedupKey and reads by id and key", () =>
        withStore((s) =>
          Effect.gen(function* () {
            const first = yield* s.createOrGetDurableWait(wait("w1", "k1"));
            expect(first).toMatchObject({ created: true, wait: { waitId: "w1", status: "pending" } });
            const again = yield* s.createOrGetDurableWait(wait("w-other", "k1"));
            expect(again.created).toBe(false);
            expect(again.wait.waitId).toBe("w1");
            expect((yield* s.getDurableWait("w1"))?.dedupKey).toBe("k1");
            expect((yield* s.getDurableWaitByDedupKey("k1"))?.waitId).toBe("w1");
            expect(yield* s.getDurableWait("nope")).toBeUndefined();
            expect((yield* Effect.flip(s.createOrGetDurableWait({ ...wait("w2", "k2"), eventName: " " })))._tag).toBe("WaitValidationError");
          }),
        ));

      it("delivers an event at most once and keeps the first payload", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createOrGetDurableWait(wait("w1", "k1"));
            const first = yield* s.resolveDurableWaitEvent({ dedupKey: "k1", payload: { reply: "hi" }, wakeupId: "wk1", resolvedAt: 2_000 });
            expect(first).toMatchObject({ delivered: true, alreadyResolved: false, wait: { status: "resolved_event", payload: { reply: "hi" }, wakeupId: "wk1", resolvedAt: 2_000 } });
            const dup = yield* s.resolveDurableWaitEvent({ waitId: "w1", payload: { reply: "second" }, resolvedAt: 3_000 });
            expect(dup).toMatchObject({ delivered: false, alreadyResolved: true, wait: { payload: { reply: "hi" } } });
            expect((yield* Effect.flip(s.resolveDurableWaitEvent({ resolvedAt: 1 })))._tag).toBe("WaitValidationError");
            expect((yield* Effect.flip(s.resolveDurableWaitEvent({ waitId: "w1", wakeupId: " ", resolvedAt: 1 })))._tag).toBe("WaitValidationError");
            expect((yield* Effect.flip(s.resolveDurableWaitEvent({ waitId: "ghost", resolvedAt: 1 })))._tag).toBe("WaitNotFoundError");
          }),
        ));

      it("settles by deadline or cancel only while pending", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createOrGetDurableWait(wait("w1", "k1"));
            yield* s.createOrGetDurableWait(wait("w2", "k2"));
            expect((yield* s.resolveDurableWaitDeadline("w1", 5_000)).status).toBe("resolved_deadline");
            expect((yield* s.resolveDurableWaitDeadline("w1", 6_000)).resolvedAt).toBe(5_000);
            expect(yield* s.cancelDurableWait("w1", 7_000)).toMatchObject({ cancelled: false, alreadyResolved: true });
            expect(yield* s.cancelDurableWait("w2", 7_000)).toMatchObject({ cancelled: true, alreadyResolved: false, wait: { status: "cancelled" } });
            expect((yield* Effect.flip(s.cancelDurableWait("ghost", 1)))._tag).toBe("WaitNotFoundError");
            expect((yield* Effect.flip(s.resolveDurableWaitDeadline("ghost", 1)))._tag).toBe("WaitNotFoundError");
          }),
        ));

      it("lists waits by filter, oldest first", () =>
        withStore((s) =>
          Effect.gen(function* () {
            yield* s.createOrGetDurableWait({ ...wait("b", "kb", { runId: "r1" }), createdAt: 2 });
            yield* s.createOrGetDurableWait({ ...wait("a", "ka", { eventName: "x.y" }), createdAt: 1 });
            yield* s.cancelDurableWait("a", 3);
            expect((yield* s.listDurableWaits()).map((w) => w.waitId)).toEqual(["a", "b"]);
            expect((yield* s.listDurableWaits({ status: "pending" })).map((w) => w.waitId)).toEqual(["b"]);
            expect((yield* s.listDurableWaits({ eventName: "x.y" })).map((w) => w.waitId)).toEqual(["a"]);
            expect((yield* s.listDurableWaits({ runId: "r1" })).map((w) => w.waitId)).toEqual(["b"]);
          }),
        ));

      it("backs the WaitService: pre-settled waits return without sleeping; elapsed deadlines settle", () =>
        withStore((s) =>
          Effect.gen(function* () {
            const svc = makeWaitService(s);
            yield* svc.registerWait({ waitId: "w1", dedupKey: "k1", eventName: "e", timeoutMs: 60_000 });
            yield* svc.deliverEvent({ dedupKey: "k1", payload: "pong" });
            const hit = yield* svc.awaitWait({ dedupKey: "k1", eventName: "e", timeoutMs: 60_000 });
            expect(hit).toMatchObject({ outcome: "event", payload: "pong" });
            const late = yield* svc.awaitWait({ dedupKey: "k2", eventName: "e", timeoutMs: 0 });
            expect(late.outcome).toBe("deadline");
            expect((yield* svc.getWaitByDedupKey("k2"))?.status).toBe("resolved_deadline");
          }),
        ));
    });
  });
}
