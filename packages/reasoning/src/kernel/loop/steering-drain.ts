/**
 * steering-drain.ts — apply queued steering messages at the iteration boundary.
 *
 * A steering message is user input queued onto a live run
 * (`RunControllerLike.drainSteering`). The kernel drains the queue once per
 * pass boundary whose next kernel step is a model call: after the run-control
 * checkpoint (so a stop wins and leaves the queue unconsumed) and before that
 * call. At such a boundary every earlier tool call already has its result, so
 * the new user turn never splits a call from its result. A boundary before an
 * act step defers the drain (see the status check below).
 *
 * Each message is appended to `state.messages` as a user turn marked with its
 * `steeringId` (so projection renders it and compaction keeps it), recorded as
 * a `user-steering` ledger fact, and announced with `UserSteeringApplied`.
 * The drain changes neither `iteration` nor `llmCalls`: it is input, not a
 * model call. It is not guidance (`pendingGuidance` is for harness-authored
 * signals) and it does not touch the exit gate or the iteration cap.
 *
 * One shared site: the pass-boundary checkpoint every strategy running the
 * kernel goes through. Strategies carry no copy.
 */
import { Effect } from "effect";
import { EventBus, emitErrorSwallowed, errorTag, type RunControllerLike } from "@reactive-agents/core";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import { transitionState, type KernelState } from "../state/kernel-state.js";
import { recordUserSteering } from "../ledger/emit.js";

/** Drain the run controller's steering queue into `state`. Same state reference when nothing is queued. */
export function drainSteeringAtBoundary(
  state: KernelState,
  runCtl: RunControllerLike,
): Effect.Effect<KernelState, never, never> {
  return Effect.gen(function* () {
    if (runCtl.drainSteering === undefined) return state;
    // Only when the next kernel step is a model call. A pass is one kernel step:
    // the boundary after a think pass that issued tool calls sits BEFORE their
    // act step (status "acting"), so a user turn there would land between the
    // assistant's tool call and its result. Defer: the queue stays intact and
    // the next boundary that precedes a think drains it.
    if (state.status !== "thinking") return state;
    let drained: ReturnType<NonNullable<RunControllerLike["drainSteering"]>>;
    try {
      drained = runCtl.drainSteering();
    } catch (err) {
      // The queue must never kill the loop (same contract as the checkpoint observers).
      yield* Effect.logWarning(`[steering] drainSteering threw at iteration ${state.iteration}: ${String(err)}`);
      return state;
    }
    if (drained.length === 0) return state;

    // The model call that first sees the message is the next one: iteration + 1,
    // the number its step carries once the think step runs.
    const appliedAt = state.iteration + 1;
    const next = transitionState(state, {
      messages: [
        ...state.messages,
        ...drained.map((m) => ({ role: "user" as const, content: m.text, steeringId: m.id })),
      ],
      ledger: recordUserSteering(state.ledger, drained, appliedAt),
    });

    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag === "Some") {
      const ctx = yield* currentRunContext;
      for (const m of drained) {
        yield* busOpt.value
          .publish({
            _tag: "UserSteeringApplied",
            runId: ctx?.runId ?? state.taskId,
            id: m.id,
            iteration: appliedAt,
            timestamp: Date.now(),
          })
          .pipe(
            Effect.catchAll((err) =>
              emitErrorSwallowed({
                site: "reasoning/src/kernel/loop/steering-drain.ts:drainSteeringAtBoundary",
                tag: errorTag(err),
              }),
            ),
          );
      }
    }
    return next;
  });
}
