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
 *
 * Across passes: plan-execute, reflexion and tree-of-thought start each pass
 * from fresh kernel state. The run's steering carrier (below) holds every
 * message the drain applied; a later pass replays the ones its thread lacks, so
 * a message applied in one pass is in every later pass's thread exactly once.
 * The replay emits no event and changes no queue: the message was applied, and
 * announced, when it was first drained.
 */
import { Effect } from "effect";
import {
  EventBus,
  emitErrorSwallowed,
  errorTag,
  type RunControllerLike,
  type SteeringMessage,
} from "@reactive-agents/core";
import { currentRunContext, getRunSlot, runSlot, type RunSlot } from "@reactive-agents/core/internal/run-scope";
import { transitionState, type KernelState } from "../state/kernel-state.js";
import { recordUserSteering } from "../ledger/emit.js";

/**
 * The run's steering carrier: the messages the drain has applied, in order. A
 * run slot, so it lives and dies with the run scope; a sub-agent's run gets its
 * own (`reset`), so a child never replays the parent's messages. One carrier
 * for every strategy, none per strategy.
 */
export const appliedSteeringSlot: RunSlot<SteeringMessage[]> = runSlot<SteeringMessage[]>("reasoning.appliedSteering", {
  child: "reset",
  fresh: () => [],
});

/**
 * The active run's carrier, or `null` outside a run scope. The slot's process
 * fallback would be shared by every unscoped caller, so an unscoped pass
 * carries nothing (a bare kernel pass is its own run).
 */
const runAppliedSteering: Effect.Effect<SteeringMessage[] | null> = Effect.flatMap(currentRunContext, (run) =>
  run === null ? Effect.succeed(null) : getRunSlot(appliedSteeringSlot),
);

/**
 * Drain the run controller's steering queue into `state`, after replaying any
 * message applied in an earlier pass that this pass's thread lacks. Same state
 * reference when there is nothing to replay and nothing queued.
 */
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
    let drained: readonly SteeringMessage[] = [];
    try {
      drained = runCtl.drainSteering();
    } catch (err) {
      // The queue must never kill the loop (same contract as the checkpoint observers).
      yield* Effect.logWarning(`[steering] drainSteering threw at iteration ${state.iteration}: ${String(err)}`);
    }
    const carrier = yield* runAppliedSteering;
    const present = new Set(state.messages.flatMap((m) => ("steeringId" in m && m.steeringId ? [m.steeringId] : [])));
    const replayed = (carrier ?? []).filter((c) => !present.has(c.id));
    if (replayed.length === 0 && drained.length === 0) return state;
    if (carrier !== null) carrier.push(...drained);

    // The model call that first sees the message is the next one: iteration + 1,
    // the number its step carries once the think step runs.
    const appliedAt = state.iteration + 1;
    const turns = [...replayed, ...drained];
    const next = transitionState(state, {
      messages: [
        ...state.messages,
        ...turns.map((m) => ({ role: "user" as const, content: m.text, steeringId: m.id })),
      ],
      ledger: recordUserSteering(state.ledger, turns, appliedAt),
    });

    // The event's `runId` must be a run id (it pairs with `UserSteeringQueued`).
    // Outside a run scope there is none, and a task id there would be a wrong
    // value in that field: publish nothing. The message is still applied above.
    const ctx = yield* currentRunContext;
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag === "Some" && ctx !== null) {
      for (const m of drained) {
        yield* busOpt.value
          .publish({
            _tag: "UserSteeringApplied",
            runId: ctx.runId,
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
