/**
 * loop-resume-epoch.ts — the loop-guard epoch a resume (or a model escalation)
 * starts.
 *
 * A run stopped by loop detection and then resumed (`loop/loop-stop.ts`
 * `resumeFromStop`) carries the very steps that tripped the guard. Left in the
 * window they would re-trip the detector on the first resumed pass and keep
 * counting as spent loop-guidance cycles. The resume appends ONE marker step
 * (a `harness_signal` stamped with {@link LOOP_RESUME_ACTOR}); every loop-guard
 * reader reads only the steps AFTER the last marker through
 * {@link stepsSinceLoopResume}. Steps are never dropped from `state.steps`
 * (the systems record stays whole): only the guard's view is windowed.
 *
 * A model escalation (`loop/model-escalation-seam.ts`) opens the same kind of
 * epoch: the stronger model starts with a clean guard view, so distress the
 * weaker model produced does not stop it on its first turn. Its marker is
 * stamped with {@link MODEL_ESCALATION_ACTOR}.
 *
 * Leaf module: type-only imports, so the detector and the guidance counter can
 * both read it without a cycle.
 */
import type { ReasoningStep } from "../../../types/index.js";

/** Intervention actor stamped on the resume's epoch marker step. */
export const LOOP_RESUME_ACTOR = "loop-stop-resume";

/** Intervention actor stamped on a model escalation's epoch marker step. */
export const MODEL_ESCALATION_ACTOR = "model-escalation";

/** True for an epoch marker step: a resume's or a model escalation's. */
export const isLoopResumeMarker = (step: ReasoningStep): boolean =>
  step.type === "harness_signal" &&
  (step.metadata?.intervention?.actor === LOOP_RESUME_ACTOR ||
    step.metadata?.intervention?.actor === MODEL_ESCALATION_ACTOR);

/** The steps after the last epoch marker (all of them when the run never had one). */
export function stepsSinceLoopResume(steps: readonly ReasoningStep[]): readonly ReasoningStep[] {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isLoopResumeMarker(steps[i]!)) return steps.slice(i + 1);
  }
  return steps;
}
