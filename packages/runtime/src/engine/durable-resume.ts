/**
 * durable-resume.ts — store-side logic for `ReactiveAgent.resume(runId)` and
 * `agent.listRuns()` (v0.12.0 track 1, Phase C).
 *
 * Keeps the SQLite/RunStore interaction out of `reactive-agent.ts`: load the
 * latest checkpoint for a run, guard against config drift, and expose status /
 * listing helpers. The actual re-execution (binding `resumeStateSlot` and
 * running the agent to completion) stays in `reactive-agent.ts`, which owns the
 * ManagedRuntime — this module only opens a self-contained RunStore layer.
 *
 * The config-hash guard compares the run's stored identity hash (written by
 * `execute-stream.ts` via `durableConfigHash`) against the resuming agent's
 * recomputed hash; a mismatch means the agent config changed since the run was
 * captured (e.g. a different system prompt) and resuming would be incoherent.
 */
import { Effect } from "effect";
import { resolve as resolvePath } from "node:path";
import { deserializeKernelState, resumeMaxIterations, serializeKernelState } from "@reactive-agents/reasoning";
import { withResumedCap } from "./loop-stop-resume.js";
import { runStoreLayerFor, type DurableStoreRef } from "../services/run-store-layer.js";
import {
  RunStoreService,
  type RunRecord,
  type RunStatus,
  type ApprovalRecord,
  type InteractionRecord,
  type ToolEffectRow,
} from "../services/run-store.js";
import {
  DurableRunNotFoundError,
  DurableConfigMismatchError,
  ApprovalStateError,
  InteractionStateError,
} from "../errors.js";

export interface ResumePayload {
  readonly run: RunRecord;
  /** Codec-serialized `KernelState` from the highest-iteration checkpoint. */
  readonly stateJson: string;
  /**
   * Tool-effect rows of the crashed run (GH #262), including terminal-less
   * `executing` ones — the caller (resumeRun) reconciles: rows still
   * `executing` are the AMBIGUOUS crash window, `succeeded` rows are
   * recovery-eligible. The kernel's act capability consumes the succeeded subset
   * via `recoveredToolEffectsSlot` and injects their recorded results
   * without re-executing.
   */
  readonly toolEffects: readonly ToolEffectRow[];
  /** Iteration of the restored checkpoint — bounds which effect rows can be re-derived. */
  readonly checkpointIteration: number;
  /**
   * The task id the run was captured under (the restored kernel state's own
   * `taskId`). The resumed run executes under it, so its lifecycle events and
   * its kernel events carry one id. Absent when the checkpoint cannot be read
   * (the resume then degrades to a fresh run under the durable run id).
   */
  readonly taskId?: string;
}

/**
 * The task id a checkpoint was captured under: `state.taskId` of the kernel
 * codec envelope (`{ codecVersion, state }`). The canonical id of a durable
 * run's events is its TASK id; the durable `runId` names the store row only.
 * Returns `undefined` on unreadable input or an empty id.
 */
export const checkpointTaskId = (stateJson: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stateJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const state = (parsed as { state?: unknown }).state;
  if (typeof state !== "object" || state === null) return undefined;
  const taskId = (state as { taskId?: unknown }).taskId;
  return typeof taskId === "string" && taskId.length > 0 ? taskId : undefined;
};

export const loadResumePayload = (params: DurableStoreRef & {
  readonly runId: string;
  readonly currentConfigHash: string;
}): Effect.Effect<
  ResumePayload,
  DurableRunNotFoundError | DurableConfigMismatchError
> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    const run = yield* store.getRun(params.runId);
    if (!run) {
      return yield* Effect.fail(
        new DurableRunNotFoundError({ runId: params.runId }),
      );
    }
    const checkpoint = yield* store.latestCheckpoint(params.runId);
    if (!checkpoint) {
      return yield* Effect.fail(
        new DurableRunNotFoundError({ runId: params.runId }),
      );
    }
    if (run.configHash !== params.currentConfigHash) {
      return yield* Effect.fail(
        new DurableConfigMismatchError({
          runId: params.runId,
          storedHash: run.configHash,
          currentHash: params.currentConfigHash,
        }),
      );
    }
    const toolEffects = yield* store.listToolEffects(params.runId);
    const taskId = checkpointTaskId(checkpoint.stateJson);
    return {
      run,
      stateJson: checkpoint.stateJson,
      toolEffects,
      checkpointIteration: checkpoint.iteration,
      ...(taskId !== undefined ? { taskId } : {}),
    };
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/**
 * The data needed to fork a NEW run from any checkpoint of a prior run
 * (Arc 1 Task 6). Unlike {@link ResumePayload}, also carries the checkpoint's
 * own `iteration` — the caller threads it into the new run's
 * `{ forkedFrom, forkedAtIteration }` provenance.
 */
export interface ForkPayload {
  readonly run: RunRecord;
  /** Codec-serialized `KernelState` from the checkpoint at-or-below `at`. */
  readonly stateJson: string;
  /** The iteration the returned checkpoint was captured at. */
  readonly iteration: number;
}

/**
 * Load the fork payload for `runId` from the RunStore at `dbPath` — the
 * checkpoint at-or-below `params.at` (defaults to the latest checkpoint, same
 * as resume, when `at` is omitted).
 *
 * Deliberately NO config-hash guard (contrast {@link loadResumePayload}): a
 * fork is an intentional counterfactual restart, not a crash recovery, so
 * restarting under a different agent config (or with `opts.model` applied by
 * the caller) is expected and desired, not an error condition.
 *
 * Fails `DurableRunNotFoundError` when the run row or a qualifying checkpoint
 * is missing.
 */
export const loadForkPayload = (params: DurableStoreRef & {
  readonly runId: string;
  readonly at?: number;
}): Effect.Effect<ForkPayload, DurableRunNotFoundError> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    const run = yield* store.getRun(params.runId);
    if (!run) {
      return yield* Effect.fail(
        new DurableRunNotFoundError({ runId: params.runId }),
      );
    }
    const checkpoint =
      params.at === undefined
        ? yield* store.latestCheckpoint(params.runId)
        : yield* store.checkpointAt(params.runId, params.at);
    if (!checkpoint) {
      return yield* Effect.fail(
        new DurableRunNotFoundError({ runId: params.runId }),
      );
    }
    return { run, stateJson: checkpoint.stateJson, iteration: checkpoint.iteration };
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/**
 * The kernel state a fork child starts from: the checkpoint's state with its
 * spend counters (`tokens`, `inputTokens`, `outputTokens`, `cost`) at zero and
 * without the origin's persisted run meter and budget limits.
 *
 * A fork is a NEW run under the forking agent's config. Its token and cost
 * budgets, its `AgentResult` spend and its cost reporting count only the model
 * calls the child makes after the fork point; the origin's iterations were
 * already paid for and reported by the origin run (2026-12-02 Cortex fork
 * audit: a fork child reported the origin's full spend after a few calls).
 * The persisted `meta.runBudgetMeter` matters most: the kernel runner raises
 * the run's fresh meter up to it on a restored state (crash-resume law), which
 * is what carried the origin's spend into the child. `meta.budgetLimits` and
 * `meta.runBudgetLimits` are the origin's limits; the child seeds its own.
 *
 * The iteration cap follows the same rule: the child gets `agentMaxIterations`
 * iterations PAST the fork point (a fresh allowance), never the origin's cap
 * and never an immediate stop. The restored iteration and LLM-call counters
 * carry over and gate the loop, so the cap is raised by them
 * (`resumeMaxIterations`), written to `meta.maxIterations` and returned for the
 * run's own cap. Without `agentMaxIterations` the restored cap stays.
 *
 * Crash-resume and `resumeRun` of the SAME run do not use this: their spend and
 * cap continue (`run-resume.ts` `resumeCap`).
 *
 * Unreadable input passes through unchanged; the run entry's resume decode
 * reports it as a load-bearing failure and starts fresh, as before.
 */
export const forkStart = (
  stateJson: string,
  agentMaxIterations: number | undefined,
): { readonly stateJson: string; readonly maxIterations?: number } => {
  let state: ReturnType<typeof deserializeKernelState>;
  try {
    state = deserializeKernelState(stateJson);
  } catch {
    return { stateJson };
  }
  const { runBudgetMeter: _meter, runBudgetLimits: _runLimits, budgetLimits: _limits, ...meta } = state.meta;
  const zeroed = { ...state, meta, tokens: 0, inputTokens: 0, outputTokens: 0, cost: 0 };
  if (agentMaxIterations === undefined) return { stateJson: serializeKernelState(zeroed) };
  const maxIterations = resumeMaxIterations(state, agentMaxIterations);
  return { stateJson: serializeKernelState(withResumedCap(zeroed, maxIterations)), maxIterations };
};

/**
 * The iteration cap a checkpoint's run was under (`meta.maxIterations`). An
 * answer to a derived run continues under it: {@link forkStart} and a
 * continuation's resume raise the cap past the iterations the origin spent, and
 * the agent's plain cap would end the answered run early. `{}` when the state
 * cannot be read or names none.
 */
export const checkpointCap = (stateJson: string): { readonly maxIterations?: number } => {
  try {
    const cap = deserializeKernelState(stateJson).meta.maxIterations;
    return cap !== undefined ? { maxIterations: cap } : {};
  } catch {
    return {};
  }
};

/** Enumerate persisted runs (newest-updated first), optionally filtered by status/userId. */
export const listDurableRuns = (params: DurableStoreRef & {
  readonly status?: RunStatus;
  readonly userId?: string;
}): Effect.Effect<readonly RunRecord[], never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    return yield* store.listRuns({ status: params.status, userId: params.userId });
  }).pipe(Effect.provide(runStoreLayerFor(params)));

export const markRunStatus = (params: DurableStoreRef & {
  readonly runId: string;
  readonly status: RunStatus;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    yield* store.setStatus(params.runId, params.status);
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/**
 * Durable HITL (Phase D): record a human's approve/deny on a run's pending
 * approval. Fails `ApprovalStateError` when the run has no pending approval (e.g.
 * already decided, completed, or never paused). Returns the decided gateId so the
 * caller can bind `approvalDecisionSlot` for the resumed run.
 */
export const decideApprovalRecord = (params: DurableStoreRef & {
  readonly runId: string;
  readonly status: "approved" | "denied";
  readonly reason?: string;
}): Effect.Effect<{ gateId: string }, ApprovalStateError> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    const pending = yield* store.getPendingApproval(params.runId);
    if (!pending) {
      return yield* Effect.fail(
        new ApprovalStateError({ runId: params.runId, detail: "no pending approval" }),
      );
    }
    yield* store.decideApproval(params.runId, pending.gateId, params.status, params.reason);
    return { gateId: pending.gateId };
  }).pipe(Effect.provide(runStoreLayerFor(params)));

export const getPendingApprovalAt = (params: DurableStoreRef & {
  readonly runId: string;
}): Effect.Effect<ApprovalRecord | undefined, never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    return yield* store.getPendingApproval(params.runId);
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/** What a run row says for the whole life of the run: its owner, lineage, workspace, model override, tool posture and origin. */
export type KeptRunFields = Pick<
  RunRecord,
  "userId" | "orgId" | "forkedFrom" | "forkedAtIteration" | "continuedFrom" | "workspace" | "modelOverride" | "toolPosture" | "origin"
>;

/** The {@link KeptRunFields} `from` names; an unset one is left out, so a spread never clears it. */
const keptFields = (from: KeptRunFields): KeptRunFields => ({
  ...(from.userId !== undefined ? { userId: from.userId } : {}),
  ...(from.orgId !== undefined ? { orgId: from.orgId } : {}),
  ...(from.forkedFrom !== undefined ? { forkedFrom: from.forkedFrom } : {}),
  ...(from.forkedAtIteration !== undefined ? { forkedAtIteration: from.forkedAtIteration } : {}),
  ...(from.continuedFrom !== undefined ? { continuedFrom: from.continuedFrom } : {}),
  ...(from.workspace !== undefined ? { workspace: from.workspace } : {}),
  ...(from.modelOverride !== undefined ? { modelOverride: from.modelOverride } : {}),
  ...(from.toolPosture !== undefined ? { toolPosture: from.toolPosture } : {}),
  ...(from.origin !== undefined ? { origin: from.origin } : {}),
});

/**
 * Durable HITL (Phase D): create (or replace) a run row for the non-streaming
 * `run()` durable path. Mirrors execute-stream's createRun so `run()` and
 * `runStream()` produce identical run rows (same config-hash guard on resume).
 * Idempotent (INSERT OR REPLACE) — safe to call again when resuming the same id:
 * the owner, lineage and workspace an existing row names stay unless the caller
 * gives new ones (status and stop record are reset, as a resume means them to
 * be). Returns those fields as the row now holds them.
 */
export const createDurableRun = (params: DurableStoreRef & KeptRunFields & {
  readonly runId: string;
  readonly agentId: string;
  readonly task: string;
  readonly configHash: string;
}): Effect.Effect<KeptRunFields, never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    const existing = yield* store.getRun(params.runId);
    const kept = {
      ...(existing !== undefined ? keptFields(existing) : {}),
      ...keptFields(params),
      // Absolute, so a resume from another process/cwd lands in the same directory.
      ...(params.workspace !== undefined ? { workspace: resolvePath(params.workspace) } : {}),
    };
    yield* store.createRun({
      runId: params.runId,
      agentId: params.agentId,
      task: params.task,
      configHash: params.configHash,
      ...kept,
    });
    return kept;
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/**
 * Give a run that starts from a restored state its first checkpoint, when it
 * has none under its own id: a fork or a `newRun` continuation. The kernel
 * checkpoints at pass boundaries, but a state restored at an open gate pauses
 * again before any pass, so nothing could load that run to answer it. A run
 * resumed under its own id already has checkpoints and is left alone.
 *
 * Keyed by the state's own iteration, so the kernel's first pass boundary
 * replaces it, and stamped with this run's task id, which its later legs run
 * under ({@link ResumePayload.taskId}). An unreadable state is not written; the
 * run entry reports it.
 */
export const seedFirstCheckpoint = (params: DurableStoreRef & {
  readonly runId: string;
  readonly taskId: string;
  readonly stateJson: string;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    if ((yield* store.latestCheckpoint(params.runId)) !== undefined) return;
    let state: ReturnType<typeof deserializeKernelState>;
    try {
      state = deserializeKernelState(params.stateJson);
    } catch {
      return;
    }
    yield* store.putCheckpoint(params.runId, state.iteration, serializeKernelState({ ...state, taskId: params.taskId }));
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/**
 * The one writer of an approval pause: status → awaiting-approval + a pending
 * approval row. Both the `run()` path (`persistApprovalPauseAt`) and the stream
 * path (`execute-stream.ts`) call it; each supplies its own store layer.
 */
export const writeApprovalPause = (
  runId: string,
  gate: { readonly gateId: string; readonly toolName: string; readonly args: unknown },
): Effect.Effect<void, never, RunStoreService> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    yield* store.setStatus(runId, "awaiting-approval");
    yield* store.putApproval({
      runId,
      gateId: gate.gateId,
      toolName: gate.toolName,
      argsJson: JSON.stringify(gate.args ?? null),
    });
  });

/** Durable HITL (Phase D): persist a paused run for the `run()` path. */
export const persistApprovalPauseAt = (params: DurableStoreRef & {
  readonly runId: string;
  readonly gate: { gateId: string; toolName: string; args: unknown };
}): Effect.Effect<void, never> =>
  writeApprovalPause(params.runId, params.gate).pipe(Effect.provide(runStoreLayerFor(params)));

// ── Agentic-UI durable interaction rail (Task 10) ────────────────────────────
// Mirror of the approval helpers above (persistApprovalPauseAt /
// decideApprovalRecord / getPendingApprovalAt) for the `request_user_input`
// pause. Semantic difference: an interaction always injects the human's value as
// the pending call's result on resume; there is no approve/deny branch.

/**
 * The one writer of an interaction pause: status → awaiting-interaction + a
 * pending interaction row. Shared by `persistInteractionPauseAt` and the stream path.
 */
export const writeInteractionPause = (
  runId: string,
  interaction: {
    readonly interactionId: string;
    readonly kind: string;
    readonly prompt: string;
    readonly schemaJson: string;
  },
): Effect.Effect<void, never, RunStoreService> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    yield* store.setStatus(runId, "awaiting-interaction");
    yield* store.putInteraction({
      runId,
      interactionId: interaction.interactionId,
      kind: interaction.kind,
      prompt: interaction.prompt,
      schemaJson: interaction.schemaJson,
    });
  });

/** Persist a paused-for-interaction run for the `run()` path. */
export const persistInteractionPauseAt = (params: DurableStoreRef & {
  readonly runId: string;
  readonly interaction: {
    interactionId: string;
    kind: string;
    prompt: string;
    schemaJson: string;
  };
}): Effect.Effect<void, never> =>
  writeInteractionPause(params.runId, params.interaction).pipe(
    Effect.provide(runStoreLayerFor(params)),
  );

/**
 * Record a human's response on a run's pending interaction. Fails
 * `InteractionStateError` when the run has no pending interaction (e.g. already
 * answered, completed, or never paused) OR when the supplied `interactionId`
 * does not match the pending one (wrong/stale id) — the store UPDATE in that
 * case matches 0 rows, which must not be treated as success. Mirrors
 * {@link decideApprovalRecord}.
 */
export const decideInteractionRecord = (params: DurableStoreRef & {
  readonly runId: string;
  readonly interactionId: string;
  readonly valueJson: string;
}): Effect.Effect<void, InteractionStateError> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    const pending = yield* store.getPendingInteraction(params.runId);
    if (!pending || pending.interactionId !== params.interactionId) {
      return yield* Effect.fail(
        new InteractionStateError({
          runId: params.runId,
          detail: pending
            ? `interactionId mismatch: pending is ${pending.interactionId}, got ${params.interactionId}`
            : "no pending interaction",
        }),
      );
    }
    const changed = yield* store.decideInteraction(params.runId, params.interactionId, params.valueJson);
    if (!changed) {
      return yield* Effect.fail(
        new InteractionStateError({ runId: params.runId, detail: "interaction already answered" }),
      );
    }
  }).pipe(Effect.provide(runStoreLayerFor(params)));

export const getPendingInteractionAt = (params: DurableStoreRef & {
  readonly runId: string;
}): Effect.Effect<InteractionRecord | undefined, never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    return yield* store.getPendingInteraction(params.runId);
  }).pipe(Effect.provide(runStoreLayerFor(params)));

/**
 * Copy a parent run's tool-effect journal rows under a continuation's new run
 * id (`resumeRun` with `newRun`). The journal is keyed by run id, so without
 * this a second resume of the continuation (after a crash before its first
 * checkpoint) would no longer see the parent's completed calls and run them
 * again. Rows are copied verbatim (status, result, error); the parent's own
 * rows are not touched.
 */
export const carryToolEffects = (params: DurableStoreRef & {
  readonly toRunId: string;
  readonly rows: readonly ToolEffectRow[];
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    for (const row of params.rows) {
      yield* store.putToolEffect({
        runId: params.toRunId,
        effectId: row.effectId,
        toolName: row.toolName,
        toolCallId: row.toolCallId,
        iteration: row.iteration,
        argsJson: row.argsJson,
      });
      if (row.status !== "executing") {
        yield* store.updateToolEffectOutcome({
          runId: params.toRunId,
          effectId: row.effectId,
          status: row.status,
          ...(row.resultContent !== undefined ? { resultContent: row.resultContent } : {}),
          ...(row.errorText !== undefined ? { errorText: row.errorText } : {}),
          ...(row.interruptKind !== undefined ? { interruptKind: row.interruptKind } : {}),
        });
      }
    }
  }).pipe(Effect.provide(runStoreLayerFor(params)));
