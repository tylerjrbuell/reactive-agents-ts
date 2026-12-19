import { describe, it, expect } from "bun:test";
import { Effect, Schema } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStoreLive, RunStoreService } from "../../src/services/run-store.js";
import {
  DecisionGateSchema,
  STIMULUS_OUTCOMES,
  StimulusEvaluatedSchema,
  WorkItemSchema,
  WorkItemTransitionSchema,
  isValidWorkItemTransition,
  type StimulusOutcome,
} from "../../src/services/run-ledger-facts.js";

const inMem = () => RunStoreLive(":memory:");

describe("RunLedger facts — WorkItem state machine & optimistic concurrency", () => {
  it("creates, gets, lists, and replays transitions across the full state machine", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const created = yield* store.createWorkItem({
          workItemId: "wi-1",
          agentId: "bot-alpha",
          title: "Triage PR #42",
          description: "Inspect failing CI and summarize",
          runId: "run-1",
          metadata: { repo: "reactive-agents-ts", pr: 42 },
          actor: "stimulus:github-pr",
          reason: "opened",
          timestamp: 1000,
        });

        const v2 = yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 1,
          toStatus: "in_progress",
          actor: "bot-alpha",
          reason: "claimed",
          timestamp: 1100,
        });

        const v3 = yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 2,
          toStatus: "waiting",
          reason: "ci running",
          timestamp: 1200,
        });

        const v4 = yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 3,
          toStatus: "needs_you",
          reason: "approval required",
          timestamp: 1300,
        });

        const v5 = yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 4,
          toStatus: "in_progress",
          reason: "approved by operator",
          timestamp: 1400,
        });

        const v6 = yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 5,
          toStatus: "done",
          reason: "comment posted",
          timestamp: 1500,
        });

        // Second item for filter checks
        yield* store.createWorkItem({
          workItemId: "wi-2",
          agentId: "bot-beta",
          title: "Draft changelog",
          runId: "run-2",
          timestamp: 2000,
        });
        yield* store.transitionWorkItem({
          workItemId: "wi-2",
          expectedVersion: 1,
          toStatus: "cancelled",
          reason: "superseded",
          timestamp: 2100,
        });

        const fetched = yield* store.getWorkItem("wi-1");
        const byAgent = yield* store.listWorkItems({ agentId: "bot-alpha" });
        const byStatus = yield* store.listWorkItems({ status: "cancelled" });
        const byRun = yield* store.listWorkItems({ runId: "run-1" });
        const transitions = yield* store.listWorkItemTransitions("wi-1");

        return { created, v2, v3, v4, v5, v6, fetched, byAgent, byStatus, byRun, transitions };
      }).pipe(Effect.provide(inMem())),
    );

    expect(res.created.status).toBe("planned");
    expect(res.created.version).toBe(1);
    expect(res.v2.version).toBe(2);
    expect(res.v3.version).toBe(3);
    expect(res.v4.version).toBe(4);
    expect(res.v5.version).toBe(5);
    expect(res.v6.version).toBe(6);
    expect(res.v6.status).toBe("done");
    expect(res.fetched).toEqual(res.v6);

    expect(res.byAgent.map((w) => w.workItemId)).toEqual(["wi-1"]);
    expect(res.byStatus.map((w) => w.workItemId)).toEqual(["wi-2"]);
    expect(res.byRun.map((w) => w.workItemId)).toEqual(["wi-1"]);

    expect(res.transitions.map((t) => [t.version, t.fromStatus, t.toStatus])).toEqual([
      [1, null, "planned"],
      [2, "planned", "in_progress"],
      [3, "in_progress", "waiting"],
      [4, "waiting", "needs_you"],
      [5, "needs_you", "in_progress"],
      [6, "in_progress", "done"],
    ]);

    // Schema roundtrip
    expect(Schema.decodeUnknownSync(WorkItemSchema)(res.fetched)).toEqual(res.fetched!);
    for (const tr of res.transitions) {
      expect(Schema.decodeUnknownSync(WorkItemTransitionSchema)(tr)).toEqual(tr);
    }
  });

  it("rejects duplicate workItemId with WorkItemAlreadyExistsError", async () => {
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-dup",
          agentId: "bot-1",
          title: "First",
        });
        return yield* Effect.flip(
          store.createWorkItem({
            workItemId: "wi-dup",
            agentId: "bot-1",
            title: "Second",
          }),
        );
      }).pipe(Effect.provide(inMem())),
    );

    expect(err._tag).toBe("WorkItemAlreadyExistsError");
    if (err._tag === "WorkItemAlreadyExistsError") {
      expect(err.workItemId).toBe("wi-dup");
    }
  });

  it("rejects unknown workItemId with WorkItemNotFoundError", async () => {
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* Effect.flip(
          store.transitionWorkItem({
            workItemId: "missing",
            expectedVersion: 1,
            toStatus: "in_progress",
          }),
        );
      }).pipe(Effect.provide(inMem())),
    );

    expect(err._tag).toBe("WorkItemNotFoundError");
  });

  it("rejects stale expectedVersion with WorkItemVersionConflictError without mutating", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-occ",
          agentId: "bot-1",
          title: "Concurrent item",
          timestamp: 100,
        });
        yield* store.transitionWorkItem({
          workItemId: "wi-occ",
          expectedVersion: 1,
          toStatus: "in_progress",
          timestamp: 200,
        });

        const err = yield* Effect.flip(
          store.transitionWorkItem({
            workItemId: "wi-occ",
            expectedVersion: 1,
            toStatus: "cancelled",
            timestamp: 300,
          }),
        );
        const current = yield* store.getWorkItem("wi-occ");
        const history = yield* store.listWorkItemTransitions("wi-occ");
        return { err, current, history };
      }).pipe(Effect.provide(inMem())),
    );

    expect(res.err._tag).toBe("WorkItemVersionConflictError");
    if (res.err._tag === "WorkItemVersionConflictError") {
      expect(res.err.expectedVersion).toBe(1);
      expect(res.err.actualVersion).toBe(2);
    }
    expect(res.current?.status).toBe("in_progress");
    expect(res.current?.version).toBe(2);
    expect(res.history).toHaveLength(2);
  });

  it("rejects disallowed transitions with WorkItemInvalidTransitionError", async () => {
    expect(isValidWorkItemTransition("planned", "done")).toBe(false);
    expect(isValidWorkItemTransition("done", "in_progress")).toBe(false);
    expect(isValidWorkItemTransition("cancelled", "planned")).toBe(false);
    expect(isValidWorkItemTransition("in_progress", "in_progress")).toBe(false);
    expect(isValidWorkItemTransition("planned", "in_progress")).toBe(true);

    const errors = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-tr",
          agentId: "bot-1",
          title: "State machine test",
        });

        // planned -> done is disallowed
        const e1 = yield* Effect.flip(
          store.transitionWorkItem({
            workItemId: "wi-tr",
            expectedVersion: 1,
            toStatus: "done",
          }),
        );

        // Move to in_progress, then try self-transition
        yield* store.transitionWorkItem({
          workItemId: "wi-tr",
          expectedVersion: 1,
          toStatus: "in_progress",
        });
        const e2 = yield* Effect.flip(
          store.transitionWorkItem({
            workItemId: "wi-tr",
            expectedVersion: 2,
            toStatus: "in_progress",
          }),
        );

        // Move to done (terminal), then try leaving done
        yield* store.transitionWorkItem({
          workItemId: "wi-tr",
          expectedVersion: 2,
          toStatus: "done",
        });
        const e3 = yield* Effect.flip(
          store.transitionWorkItem({
            workItemId: "wi-tr",
            expectedVersion: 3,
            toStatus: "in_progress",
          }),
        );

        return [e1, e2, e3];
      }).pipe(Effect.provide(inMem())),
    );

    for (const err of errors) {
      expect(err._tag).toBe("WorkItemInvalidTransitionError");
    }
  });

  it("rejects invalid WorkItem payloads with RunLedgerValidationError", async () => {
    const errors = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const e1 = yield* Effect.flip(
          store.createWorkItem({
            workItemId: "   ",
            agentId: "bot-1",
            title: "Valid title",
          }),
        );
        const e2 = yield* Effect.flip(
          store.createWorkItem({
            workItemId: "wi-bad-title",
            agentId: "bot-1",
            title: "",
          }),
        );
        yield* store.createWorkItem({
          workItemId: "wi-bad-ver",
          agentId: "bot-1",
          title: "Valid",
        });
        const e3 = yield* Effect.flip(
          store.transitionWorkItem({
            workItemId: "wi-bad-ver",
            expectedVersion: 0,
            toStatus: "in_progress",
          }),
        );
        return [e1, e2, e3];
      }).pipe(Effect.provide(inMem())),
    );

    for (const err of errors) {
      expect(err._tag).toBe("RunLedgerValidationError");
    }
  });
});

describe("RunLedger facts — DecisionGate single-active, idempotency, and Arc 2 sync", () => {
  it("enforces single-active-question per WorkItem and unlocks after answer or cancel", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-g1",
          agentId: "bot-1",
          title: "Deploy release",
        });

        const g1 = yield* store.openDecisionGate({
          gateId: "gate-1",
          workItemId: "wi-g1",
          kind: "decision",
          prompt: "Target environment?",
          options: ["staging", "prod"],
          timestamp: 1000,
        });

        const active1 = yield* store.getActiveDecisionGate("wi-g1");

        // Second pending gate on same work item must conflict
        const activeConflict = yield* Effect.flip(
          store.openDecisionGate({
            gateId: "gate-2",
            workItemId: "wi-g1",
            kind: "decision",
            prompt: "Another question?",
            timestamp: 1050,
          }),
        );

        // Duplicate gateId must conflict
        const dupConflict = yield* Effect.flip(
          store.openDecisionGate({
            gateId: "gate-1",
            workItemId: "wi-g1",
            kind: "decision",
            prompt: "Dup",
            timestamp: 1060,
          }),
        );

        // Cancel g1 -> unlocks opening g2
        const cancelled = yield* store.cancelDecisionGate("gate-1", "no longer needed", 1100);
        const cancelAgain = yield* store.cancelDecisionGate("gate-1", "ignored", 1150);
        const activeAfterCancel = yield* store.getActiveDecisionGate("wi-g1");

        const g2 = yield* store.openDecisionGate({
          gateId: "gate-2",
          workItemId: "wi-g1",
          kind: "decision",
          prompt: "Confirm rollout?",
          timestamp: 1200,
        });

        const all = yield* store.listDecisionGates({ workItemId: "wi-g1" });
        return {
          g1,
          active1,
          activeConflict,
          dupConflict,
          cancelled,
          cancelAgain,
          activeAfterCancel,
          g2,
          all,
        };
      }).pipe(Effect.provide(inMem())),
    );

    expect(res.active1).toEqual(res.g1);
    expect(res.activeConflict._tag).toBe("DecisionGateConflictError");
    if (res.activeConflict._tag === "DecisionGateConflictError") {
      expect(res.activeConflict.reason).toBe("active-gate-exists");
      expect(res.activeConflict.existingGateId).toBe("gate-1");
    }
    expect(res.dupConflict._tag).toBe("DecisionGateConflictError");
    if (res.dupConflict._tag === "DecisionGateConflictError") {
      expect(res.dupConflict.reason).toBe("duplicate-gate-id");
    }
    expect(res.cancelled.status).toBe("cancelled");
    expect(res.cancelAgain).toEqual(res.cancelled);
    expect(res.activeAfterCancel).toBeUndefined();
    expect(res.g2.status).toBe("pending");
    expect(res.all.map((g) => g.gateId)).toEqual(["gate-1", "gate-2"]);
  });

  it("supports idempotent re-answer (key-order independent) and rejects conflicting re-answer or cancelled gate", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-idem",
          agentId: "bot-1",
          title: "Pick config",
        });

        yield* store.openDecisionGate({
          gateId: "gate-idem",
          workItemId: "wi-idem",
          kind: "decision",
          prompt: "Choose rollout params",
          timestamp: 1000,
        });

        const first = yield* store.answerDecisionGate({
          gateId: "gate-idem",
          answer: { env: "staging", retries: 3, nested: { b: 2, a: 1 } },
          decidedBy: "user-1",
          reason: "safe default",
          timestamp: 1500,
        });

        // Re-answer with same semantic JSON object in different key order -> idempotent
        const replay = yield* store.answerDecisionGate({
          gateId: "gate-idem",
          answer: { nested: { a: 1, b: 2 }, retries: 3, env: "staging" },
          decidedBy: "user-2",
          timestamp: 1600,
        });

        // Conflicting answer -> DecisionGateConflictError
        const conflict = yield* Effect.flip(
          store.answerDecisionGate({
            gateId: "gate-idem",
            answer: { env: "prod", retries: 0 },
            timestamp: 1700,
          }),
        );

        // Cancelling an already-answered gate -> DecisionGateConflictError
        const cancelAnswered = yield* Effect.flip(
          store.cancelDecisionGate("gate-idem", "too late", 1800),
        );

        // Answering a cancelled gate -> gate-cancelled
        yield* store.openDecisionGate({
          gateId: "gate-cancel",
          workItemId: "wi-idem",
          kind: "decision",
          prompt: "Will be cancelled",
          timestamp: 1900,
        });
        yield* store.cancelDecisionGate("gate-cancel", "aborted", 1950);
        const answerCancelled = yield* Effect.flip(
          store.answerDecisionGate({
            gateId: "gate-cancel",
            answer: "yes",
            timestamp: 2000,
          }),
        );

        return { first, replay, conflict, cancelAnswered, answerCancelled };
      }).pipe(Effect.provide(inMem())),
    );

    expect(res.first.idempotent).toBe(false);
    expect(res.first.gate.status).toBe("answered");
    expect(res.replay.idempotent).toBe(true);
    expect(res.replay.gate).toEqual(res.first.gate);
    expect(res.replay.gate.decidedAt).toBe(1500);
    expect(res.replay.gate.decidedBy).toBe("user-1");

    expect(res.conflict._tag).toBe("DecisionGateConflictError");
    if (res.conflict._tag === "DecisionGateConflictError") {
      expect(res.conflict.reason).toBe("already-answered-differently");
    }
    expect(res.cancelAnswered._tag).toBe("DecisionGateConflictError");
    if (res.cancelAnswered._tag === "DecisionGateConflictError") {
      expect(res.cancelAnswered.reason).toBe("already-answered");
    }
    expect(res.answerCancelled._tag).toBe("DecisionGateConflictError");
    if (res.answerCancelled._tag === "DecisionGateConflictError") {
      expect(res.answerCancelled.reason).toBe("gate-cancelled");
    }

    expect(Schema.decodeUnknownSync(DecisionGateSchema)(res.first.gate)).toEqual(res.first.gate);
  });

  it("syncs answered DecisionGates with Arc 2 run_approvals and run_interactions", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createRun({
          runId: "run-arc2",
          agentId: "bot-1",
          task: "deploy",
          configHash: "h1",
        });
        yield* store.createWorkItem({
          workItemId: "wi-arc2",
          agentId: "bot-1",
          title: "Arc 2 synced work item",
          runId: "run-arc2",
        });

        // 1) Approval sync
        yield* store.putApproval({
          runId: "run-arc2",
          gateId: "arc2-ap-1",
          toolName: "shell-execute",
          argsJson: '{"cmd":"deploy"}',
        });
        yield* store.openDecisionGate({
          gateId: "dg-ap-1",
          workItemId: "wi-arc2",
          kind: "approval",
          prompt: "Approve deploy?",
          runId: "run-arc2",
          approvalGateId: "arc2-ap-1",
        });
        const apBefore = yield* store.getPendingApproval("run-arc2");
        yield* store.answerDecisionGate({
          gateId: "dg-ap-1",
          decision: "approved",
          decidedBy: "alice",
          reason: "LGTM",
        });
        const apAfter = yield* store.getPendingApproval("run-arc2");
        const apDoubleDecide = yield* store.decideApproval("run-arc2", "arc2-ap-1", "denied");

        // 2) Interaction sync
        yield* store.putInteraction({
          runId: "run-arc2",
          interactionId: "arc2-int-1",
          kind: "select",
          schemaJson: '{"type":"string"}',
          prompt: "Pick region",
        });
        yield* store.openDecisionGate({
          gateId: "dg-int-1",
          workItemId: "wi-arc2",
          kind: "interaction",
          prompt: "Pick region",
          options: ["us-east", "eu-west"],
          runId: "run-arc2",
          interactionId: "arc2-int-1",
        });
        const intBefore = yield* store.getPendingInteraction("run-arc2");
        yield* store.answerDecisionGate({
          gateId: "dg-int-1",
          answer: "eu-west",
          decidedBy: "alice",
        });
        const intAfter = yield* store.getPendingInteraction("run-arc2");
        const intDoubleDecide = yield* store.decideInteraction("run-arc2", "arc2-int-1", '"us-east"');

        return {
          apBefore,
          apAfter,
          apDoubleDecide,
          intBefore,
          intAfter,
          intDoubleDecide,
        };
      }).pipe(Effect.provide(inMem())),
    );

    expect(res.apBefore?.status).toBe("pending");
    expect(res.apAfter).toBeUndefined();
    expect(res.apDoubleDecide).toBe(false);

    expect(res.intBefore?.status).toBe("pending");
    expect(res.intAfter).toBeUndefined();
    expect(res.intDoubleDecide).toBe(false);
  });

  it("rejects opening a gate on an unknown WorkItem and answering an unknown gate", async () => {
    const [openErr, answerErr] = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const e1 = yield* Effect.flip(
          store.openDecisionGate({
            gateId: "g-orphan",
            workItemId: "no-such-wi",
            kind: "decision",
            prompt: "Hello?",
          }),
        );
        const e2 = yield* Effect.flip(
          store.answerDecisionGate({
            gateId: "no-such-gate",
            answer: "ok",
          }),
        );
        return [e1, e2] as const;
      }).pipe(Effect.provide(inMem())),
    );

    expect(openErr._tag).toBe("WorkItemNotFoundError");
    expect(answerErr._tag).toBe("DecisionGateNotFoundError");
  });
});

describe("RunLedger facts — StimulusEvaluated persistence & replay queries", () => {
  it("persists and replays all 7 outcome kinds with deterministic filtering", async () => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        const recorded = [];
        for (let i = 0; i < STIMULUS_OUTCOMES.length; i++) {
          const outcome = STIMULUS_OUTCOMES[i]!;
          const fact = yield* store.recordStimulusEvaluated({
            evaluationId: `eval-${i + 1}`,
            ruleId: i % 2 === 0 ? "rule-pr" : "rule-cron",
            entityKey: `repo/pr#${i + 1}`,
            stateHash: `sha256-${i + 1}`,
            outcome,
            reason: `reason-${outcome}`,
            timestamp: 1000 + i * 100,
            ...(outcome === "fired" ? { workItemId: "wi-fired", runId: "run-fired" } : {}),
            metadata: { index: i },
          });
          recorded.push(fact);
        }

        // Auto-generated evaluationId when omitted
        const autoIdFact = yield* store.recordStimulusEvaluated({
          ruleId: "rule-pr",
          entityKey: "repo/pr#auto",
          stateHash: "sha256-auto",
          outcome: "fired",
          reason: "auto-id",
          timestamp: 1000, // same timestamp as eval-1; rowid tie-breaker keeps it after eval-1
        });

        const all = yield* store.listStimulusEvaluations();
        const byRule = yield* store.listStimulusEvaluations({ ruleId: "rule-cron" });
        const byEntity = yield* store.listStimulusEvaluations({ entityKey: "repo/pr#3" });
        const bySingleOutcome = yield* store.listStimulusEvaluations({
          outcome: "quiet_hours_deferred",
        });
        const byMultiOutcome = yield* store.listStimulusEvaluations({
          outcome: ["deduped", "debounced", "edge_suppressed"],
        });
        const byEmptyOutcome = yield* store.listStimulusEvaluations({ outcome: [] });
        const byWorkItem = yield* store.listStimulusEvaluations({ workItemId: "wi-fired" });
        const byWindow = yield* store.listStimulusEvaluations({
          since: 1200,
          until: 1400,
        });
        const limited = yield* store.listStimulusEvaluations({ limit: 3 });

        return {
          recorded,
          autoIdFact,
          all,
          byRule,
          byEntity,
          bySingleOutcome,
          byMultiOutcome,
          byEmptyOutcome,
          byWorkItem,
          byWindow,
          limited,
        };
      }).pipe(Effect.provide(inMem())),
    );

    expect(res.recorded).toHaveLength(7);
    expect(res.autoIdFact.evaluationId.length).toBeGreaterThan(0);

    // Every single one of the 7 outcomes is present
    const seenOutcomes = new Set<StimulusOutcome>(res.all.map((f) => f.outcome));
    for (const outcome of STIMULUS_OUTCOMES) {
      expect(seenOutcomes.has(outcome)).toBe(true);
    }

    // Deterministic chronological replay ordering (timestamp ASC, rowid ASC)
    expect(res.all[0]?.evaluationId).toBe("eval-1");
    expect(res.all[1]?.evaluationId).toBe(res.autoIdFact.evaluationId);
    expect(res.all[2]?.evaluationId).toBe("eval-2");

    expect(res.byRule.every((f) => f.ruleId === "rule-cron")).toBe(true);
    expect(res.byEntity.map((f) => f.outcome)).toEqual(["debounced"]);
    expect(res.bySingleOutcome.map((f) => f.outcome)).toEqual(["quiet_hours_deferred"]);
    expect(res.byMultiOutcome.map((f) => f.outcome)).toEqual([
      "deduped",
      "debounced",
      "edge_suppressed",
    ]);
    expect(res.byEmptyOutcome).toEqual([]);
    expect(res.byWorkItem.map((f) => f.evaluationId)).toEqual(["eval-1"]);
    expect(res.byWindow.map((f) => f.timestamp)).toEqual([1200, 1300, 1400]);
    expect(res.limited).toHaveLength(3);

    // Schema roundtrip
    for (const fact of res.all) {
      expect(Schema.decodeUnknownSync(StimulusEvaluatedSchema)(fact)).toEqual(fact);
    }
  });

  it("enforces immutability by rejecting duplicate evaluationId", async () => {
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.recordStimulusEvaluated({
          evaluationId: "eval-immutable",
          ruleId: "r1",
          entityKey: "e1",
          stateHash: "h1",
          outcome: "fired",
          reason: "first",
        });
        return yield* Effect.flip(
          store.recordStimulusEvaluated({
            evaluationId: "eval-immutable",
            ruleId: "r1",
            entityKey: "e1",
            stateHash: "h1",
            outcome: "deduped",
            reason: "attempted overwrite",
          }),
        );
      }).pipe(Effect.provide(inMem())),
    );

    expect(err._tag).toBe("RunLedgerValidationError");
  });

  it("persists runs, work items, decision gates, and stimulus evaluations together in the same runs.db", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-runledger-facts-"));
    const dbPath = join(dir, "runs.db");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          yield* store.createRun({
            runId: "r-persist",
            agentId: "bot-p",
            task: "watch",
            configHash: "ch",
          });
          yield* store.createWorkItem({
            workItemId: "wi-persist",
            agentId: "bot-p",
            title: "Persist across reopen",
            runId: "r-persist",
          });
          yield* store.openDecisionGate({
            gateId: "dg-persist",
            workItemId: "wi-persist",
            kind: "decision",
            prompt: "Continue?",
            runId: "r-persist",
          });
          yield* store.recordStimulusEvaluated({
            evaluationId: "st-persist",
            ruleId: "rule-p",
            entityKey: "ent-p",
            stateHash: "hash-p",
            outcome: "fired",
            reason: "triggered",
            workItemId: "wi-persist",
            runId: "r-persist",
          });
        }).pipe(Effect.provide(RunStoreLive(dbPath))),
      );

      // Reopen the exact same runs.db in a new scoped layer
      const reloaded = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const run = yield* store.getRun("r-persist");
          const wi = yield* store.getWorkItem("wi-persist");
          const gate = yield* store.getActiveDecisionGate("wi-persist");
          const stimuli = yield* store.listStimulusEvaluations({ workItemId: "wi-persist" });
          return { run, wi, gate, stimuli };
        }).pipe(Effect.provide(RunStoreLive(dbPath))),
      );

      expect(reloaded.run?.runId).toBe("r-persist");
      expect(reloaded.wi?.workItemId).toBe("wi-persist");
      expect(reloaded.gate?.gateId).toBe("dg-persist");
      expect(reloaded.stimuli.map((s) => s.evaluationId)).toEqual(["st-persist"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
