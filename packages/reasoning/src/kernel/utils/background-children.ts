/**
 * background-children.ts — harness-level auto-join for in-flight background
 * sub-agents spawned by a run.
 *
 * When a parent run yields (proposes to finish via `disposeModelExit`) while
 * one or more background children are still running, the harness awaits them
 * at 0 LLM tokens via the run-scoped {@link backgroundChildrenSlot}, records
 * their settled results as an observation step, and wakes the model once to
 * synthesize its final answer. The run's abort/timeout signal interrupts the
 * await immediately, and the run scope's finalizer cancels the in-flight
 * child fibers.
 *
 * Declared here (not in `core`) so `reasoning` stays decoupled from `runtime`
 * without widening core's surface; `runtime` binds it in `startRun` and
 * `childRunScope`.
 */
import { Effect } from "effect";
import { getRunSlot, runControllerSlot, runSlot } from "@reactive-agents/core/internal/run-scope";
import { transitionState, type KernelState } from "../state/kernel-state.js";
import { makeStep } from "../capabilities/sense/step-utils.js";
import { makeObservationResult } from "./observation-helpers.js";
import { emitGuardFired } from "./diagnostics.js";

/** One settled background child returned by auto-join. */
export interface BackgroundChildrenJoinItem {
  readonly id: string;
  readonly name: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly success: boolean;
  readonly summary: string;
  /** Optional concise error reason when the child failed. */
  readonly error?: string;
  /** Optional terminal reason (e.g. max_iterations, abstained, timeout) when failed/partial. */
  readonly terminatedBy?: string;
}

/** Result of waiting for all currently in-flight background children. */
export interface BackgroundChildrenJoinResult {
  readonly finished: readonly BackgroundChildrenJoinItem[];
  readonly stillRunning: readonly { readonly id: string; readonly name: string }[];
  readonly timedOut: boolean;
  /** True when the wait ended early because a live steering message arrived. */
  readonly wokeBySteering?: boolean;
}

/** Run-scoped handle that lets the kernel auto-join background children at 0 LLM tokens. */
export interface BackgroundChildrenJoiner {
  /** Number of background sub-agents spawned by this run that are still in flight. */
  readonly pendingCount: () => number;
  /**
   * Await all currently in-flight background sub-agents at 0 LLM tokens.
   * Returns `null` when nothing was pending.
   * Interruptible by parent run abort/timeout, and races `wakeSignal` when provided
   * so live user steering wakes the parent immediately.
   */
  readonly joinAll: (wakeSignal?: Effect.Effect<void>) => Effect.Effect<BackgroundChildrenJoinResult | null>;
}

/**
 * Run slot carrying the current run's {@link BackgroundChildrenJoiner}.
 * Resets to `null` for sub-agent scopes unless the runtime binds the child's
 * own joiner (so a parent never auto-joins grandchildren or vice versa).
 */
export const backgroundChildrenSlot = runSlot<BackgroundChildrenJoiner | null>(
  "reasoning.backgroundChildren",
  { child: "reset", fresh: () => null },
);

/** Render joined background child results into a concise observation for the model. */
export function formatJoinedBackgroundChildren(result: BackgroundChildrenJoinResult): string {
  const sections: string[] = [];
  if (result.finished.length > 0) {
    sections.push(
      `Background sub-agents finished (${result.finished.length}):`,
      ...result.finished.map((item) => {
        const mark = item.success ? "✓" : "✗";
        const trimmedSummary = item.summary.trim();
        const trimmedError = item.error?.trim();
        const trimmedTerminatedBy = item.terminatedBy?.trim();
        const conciseError =
          trimmedError !== undefined && trimmedError.length > 0
            ? trimmedError.length > 240
              ? `${trimmedError.slice(0, 239)}…`
              : trimmedError
            : undefined;
        const reasonDetail =
          conciseError !== undefined
            ? trimmedTerminatedBy !== undefined &&
              trimmedTerminatedBy.length > 0 &&
              !conciseError.includes(trimmedTerminatedBy)
              ? `${conciseError} (terminatedBy: ${trimmedTerminatedBy})`
              : conciseError
            : trimmedTerminatedBy !== undefined && trimmedTerminatedBy.length > 0
              ? `terminatedBy: ${trimmedTerminatedBy}`
              : undefined;
        const body =
          !item.success && reasonDetail !== undefined
            ? trimmedSummary.length > 0 && !trimmedSummary.includes(reasonDetail)
              ? `${trimmedSummary}\nError: ${reasonDetail}`
              : `Error: ${reasonDetail}`
            : trimmedSummary.length > 0
              ? trimmedSummary
              : reasonDetail !== undefined
                ? `(no summary; status: ${item.status}, ${reasonDetail})`
                : `(no summary; status: ${item.status})`;
        return `${mark} Sub-agent "${item.name}" (${item.id}, ${item.status}):\n${body}`;
      }),
    );
  }
  if (result.stillRunning.length > 0) {
    const names = result.stillRunning.map((c) => `${c.name} (${c.id})`).join(", ");
    sections.push(
      result.wokeBySteering
        ? `Paused auto-join because new user steering arrived. Still running (${result.stillRunning.length}): ${names}. Apply the user steering message next; still-running sub-agents will report back automatically when your turn ends.`
        : result.timedOut
          ? `⏳ Still running after auto-join timeout (${result.stillRunning.length}): ${names}. You may answer with the finished results or stop stuck sub-agents with manage-agents.`
          : `⏳ Still running (${result.stillRunning.length}): ${names}.`,
    );
  }
  if (!result.wokeBySteering) {
    sections.push("Use these background sub-agent results to write your final answer.");
  }
  return sections.join("\n\n");
}

/**
 * If the current run has in-flight background sub-agents, wait for them at
 * 0 LLM tokens (or wake immediately when live steering is queued), append
 * their results as an observation step, and return a `thinking` state so the
 * model wakes to handle steering or synthesize its final answer.
 * Returns `null` when no background children are pending.
 */
export function tryAutoJoinBackgroundChildren(
  state: KernelState,
  taskId: string,
): Effect.Effect<KernelState | null, never, never> {
  return Effect.gen(function* () {
    const joiner = yield* getRunSlot(backgroundChildrenSlot);
    if (joiner === null || joiner.pendingCount() === 0) return null;

    const runCtl = yield* getRunSlot(runControllerSlot);
    const wakeSignal =
      runCtl?.onSteeringQueued !== undefined
        ? Effect.async<void>((resume) => {
            const off = runCtl.onSteeringQueued!(() => resume(Effect.void));
            return Effect.sync(off);
          })
        : undefined;

    const joined = yield* joiner.joinAll(wakeSignal);
    if (joined === null || (joined.finished.length === 0 && joined.stillRunning.length === 0)) {
      return null;
    }

    const anyFailed = joined.finished.some((item) => !item.success);
    const content = formatJoinedBackgroundChildren(joined);
    yield* emitGuardFired({
      taskId,
      iteration: state.iteration,
      guard: "background_auto_join",
      outcome: "block",
      reason: joined.wokeBySteering ? "auto_join_woken_by_steering" : "auto_joined_background_children",
      metadata: {
        finished: joined.finished.length,
        stillRunning: joined.stillRunning.length,
        timedOut: joined.timedOut,
        ...(joined.wokeBySteering ? { wokeBySteering: true } : {}),
      },
    });

    const obsStep = makeStep("observation", content, {
      observationResult: makeObservationResult("manage-agents", !anyFailed && !joined.timedOut, content),
      frameworkInstrumentation: "background-auto-join",
    });

    return transitionState(state, {
      status: "thinking",
      steps: [...state.steps, obsStep],
      messages: [
        ...state.messages,
        { role: "user" as const, content, durableReport: true as const },
      ],
      error: null,
      meta: { ...state.meta, terminatedBy: undefined },
    });
  });
}
