/**
 * The runner's loop bound: `iteration < max && llmCalls < max` (`llmCalls`
 * alone after an approval pause, {@link approvalPauseSplitRounds}).
 */
import type { KernelInput, KernelState } from "../state/kernel-state.js";

/**
 * True on a leg resumed with an approval decision, where the model calls alone
 * bound the run. An approval pause splits one tool batch into several act
 * rounds, and each round advances `iteration`, so that counter runs ahead of
 * the model calls made: counting it would drop the batch's held calls, or take
 * the tools or the answer from the model, for a split it did not cause.
 * `llmCalls` is restored with the checkpoint, so all legs share one cap. A
 * kernel that does not count its model calls keeps the iteration bound.
 */
const approvalPauseSplitRounds = (state: KernelState, input: KernelInput): boolean =>
  input.approvalDecision !== undefined && (state.llmCalls ?? 0) > 0;

/** `iteration` as the loop bound counts it: the model calls made, after an approval pause. */
const boundedIteration = (state: KernelState, input: KernelInput): number =>
  approvalPauseSplitRounds(state, input) ? state.llmCalls ?? 0 : state.iteration;

/** The runner's loop bound: one more pass may start. */
export function withinLoopBound(state: KernelState, input: KernelInput, maxIterations: number): boolean {
  return boundedIteration(state, input) < maxIterations && (state.llmCalls ?? 0) < maxIterations;
}
