/**
 * run-interrupt.ts — how a durable run that did not complete is left behind.
 *
 * A durable run ends in one of three ways: it completes, it waits on a person
 * (approval / question; their own rails), or it is interrupted. An interrupted
 * run (a user stop or pause, an abort, a thrown error, a failed or loop-stopped
 * result) must stay continuable from where it was: this module owns the pure
 * decision and the one persistence step.
 *
 *   - {@link classifyEnd}: is this end an interruption, and of what kind.
 *   - {@link persistInterrupt}: write the run's LAST noted state as the final
 *     checkpoint (the state after the last finished iteration, tool results
 *     included), the typed stop record, and the status (`paused` / `stopped` /
 *     `failed`). `agent.resumeRun(runId)` then continues from that state and the
 *     effect journal keeps completed tool calls from running again.
 *
 * A run in a loop stop keeps the kernel's own final checkpoint (no snapshot is
 * written for it). A crash writes nothing (nothing runs): its row stays
 * `running` with its last per-iteration checkpoint, and resumes the same way.
 */
import { Effect } from "effect";
import { buildStopRecordFromSerialized, isUserStopReason } from "@reactive-agents/reasoning";
import { RunStoreService, type RunStatus } from "../services/run-store.js";
import {
  summarizeLoopStop,
  type LoopStopSummary,
  type RunStopKind,
  type RunStopSummary,
} from "../loop-stop-summary.js";
import { loopStopOfResult } from "./loop-stop-resume.js";
import type { AgentResult } from "../builder/agent-result.js";

/** The stop kinds a person can request on a live run (`agent.pauseRun` / `agent.stopRun`). */
export type UserStopKind = "user-paused" | "user-stopped";

/** The last state a run noted: the codec-serialized kernel state and its iteration. */
export interface RunSnapshot {
  readonly serialized: string;
  readonly iteration: number;
}

/** The run row status an interruption of this kind leaves. */
export const statusOfStop = (kind: RunStopKind): RunStatus => {
  switch (kind) {
    case "user-paused":
      return "paused";
    case "user-stopped":
    case "loop":
      return "stopped";
    case "error":
    case "crash":
    case "budget":
    case "timeout":
      return "failed";
  }
};

/** The slice of a run result the end of a durable run is classified from. */
export interface EndedRun {
  readonly success?: boolean | undefined;
  readonly terminatedBy?: string | undefined;
  readonly error?: string | undefined;
  readonly loopStop?: LoopStopSummary | undefined;
  readonly metadata?: AgentResult["metadata"] | undefined;
}

/** An interruption: its kind, a one-line reason, and the stop record when the run already carries one. */
export interface Interruption {
  readonly kind: RunStopKind;
  readonly reason: string;
  readonly stop?: RunStopSummary;
}

/**
 * The kernel's own terminal reason for the run, from the terminal outcome it
 * attaches to the result. A user stop ships the answer so far as an honest
 * partial (`success: false`, outstanding `stopped_by_request`) while the
 * public `terminatedBy` stays a core enum value; the raw reason
 * (`stop_requested` / `terminate_requested`) is read here.
 */
const kernelTerminalReason = (result: EndedRun): string | undefined => {
  const outcome: unknown = result.metadata?.extensions?.["terminalOutcome"];
  const reason: unknown = typeof outcome === "object" && outcome !== null ? Reflect.get(outcome, "terminatedBy") : undefined;
  return typeof reason === "string" ? reason : undefined;
};

/**
 * What a failed result ended as: a spent iteration cap, a spent token or cost
 * budget, a timeout, or an error. Read from the kernel's raw terminal reason
 * when the result carries one, else from the public `terminatedBy`. The public
 * value is a closed set that narrows a budget stop to `max_iterations` and a
 * killswitch timeout to `guard_stop` (or `end_turn` once the run's last answer
 * is discarded), so only the raw reason tells them apart.
 *
 * Reasons are stable codes a host can word: `max_iterations` for the cap (also
 * the `maxIterations()` killswitch's `max-iterations:N`), the raw budget code
 * (`budget_exceeded`, or the `budgetLimit()` killswitch's
 * `budget-limit:tokens:used/max` / `budget-limit:cost:...`), the raw timeout
 * code (`timeout-after:50ms`). An error keeps the result's error text. The
 * prose in `error` is never classified.
 */
const failureOf = (result: EndedRun): Interruption => {
  const ended = kernelTerminalReason(result) ?? result.terminatedBy ?? "";
  if (ended === "max_iterations" || ended.startsWith("max-iterations:")) return { kind: "budget", reason: "max_iterations" };
  if (/budget/.test(ended)) return { kind: "budget", reason: ended };
  if (/timeout|timed_out/.test(ended)) return { kind: "timeout", reason: ended };
  return { kind: "error", reason: result.error ?? result.terminatedBy ?? "the run failed" };
};

/**
 * Whether a run's result is an interruption, and of what kind. `requested` is
 * the stop a person asked for on the run's controller; it only counts when the
 * run actually ended on it (a run that finished its work while the request was
 * in flight completed). Order: a requested stop, a loop-guard stop, a failed
 * result. `undefined` means the run completed.
 */
export const classifyEnd = (
  result: EndedRun,
  requested: UserStopKind | undefined,
): Interruption | undefined => {
  const ended = kernelTerminalReason(result) ?? result.terminatedBy;
  if (requested !== undefined && isUserStopReason(ended)) {
    return { kind: requested, reason: requested };
  }
  const loop = result.loopStop ?? summaryOfRelayedLoopStop(result);
  // A controller early stop can still ship a good answer (`success: true`): that run completed, the record only says why the loop ended.
  if (loop !== undefined && result.success !== true) return { kind: "loop", reason: loop.reason, stop: { ...loop, kind: "loop" } };
  // A spent iteration cap and a spent token/cost budget are both kind "budget"; the reason code tells a host which one.
  if (result.success === false) return failureOf(result);
  return undefined;
};

const summaryOfRelayedLoopStop = (result: EndedRun) => {
  const record = result.metadata !== undefined ? loopStopOfResult({ metadata: result.metadata }) : undefined;
  return record !== undefined ? summarizeLoopStop(record) : undefined;
};

/**
 * Persist an interruption: the snapshot as a FALLBACK final checkpoint (one
 * past its iteration, so it wins `latestCheckpoint`), the stop record, then the
 * status. The fallback is written only when the store has no row newer than the
 * snapshot's iteration: the kernel checkpoints its own final state (iteration
 * + 1) on a user stop, a terminate and a loop stop, and that row is kept (no
 * duplicate, no race). A stop record the run does not already carry takes its
 * `unfinished` items from the final kernel state; `toolsDone` comes from the
 * effect journal. Returns the stop record written. Never fails (a store defect
 * is the caller's swallowed-error site).
 */
export const persistInterrupt = (params: {
  readonly runId: string;
  readonly kind: RunStopKind;
  readonly reason: string;
  readonly snapshot?: RunSnapshot;
  /** The run's task: the goal of the stop record's unfinished items. */
  readonly task?: string;
  /** A stop record the run already carries (a loop stop): written as is, no snapshot. */
  readonly stop?: RunStopSummary;
}): Effect.Effect<RunStopSummary, never, RunStoreService> =>
  Effect.gen(function* () {
    const store = yield* RunStoreService;
    const { runId, kind } = params;
    const { snapshot } = params;
    const kept = yield* store.latestCheckpoint(runId);
    const needsFallback =
      params.stop === undefined && snapshot !== undefined && (kept === undefined || kept.iteration <= snapshot.iteration);
    if (needsFallback) yield* store.putCheckpoint(runId, snapshot.iteration + 1, snapshot.serialized);
    const iteration = snapshot?.iteration ?? kept?.iteration ?? 0;
    const finalState = needsFallback ? snapshot.serialized : (kept?.stateJson ?? snapshot?.serialized);
    const unfinished =
      params.stop === undefined && finalState !== undefined
        ? (buildStopRecordFromSerialized(finalState, {
            reason: params.reason,
            ...(params.task !== undefined ? { goal: params.task } : {}),
          })?.unfinished ?? [])
        : [];
    const calls = new Map<string, number>();
    for (const row of yield* store.listToolEffects(runId)) {
      if (row.status === "succeeded") calls.set(row.toolName, (calls.get(row.toolName) ?? 0) + 1);
    }
    const summary: RunStopSummary = params.stop ?? {
      kind,
      reason: params.reason,
      toolsDone: [...calls].map(([tool, n]) => ({ tool, calls: n })),
      unfinished: [...unfinished],
      iteration,
    };
    yield* store.setStop(runId, summary);
    yield* store.setStatus(runId, statusOfStop(kind));
    return summary;
  });
