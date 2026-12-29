/**
 * strategy-evaluator.ts — the classifier-skip rule shared by the adaptive
 * strategy and contract decomposition.
 *
 * The LLM-backed strategy switch evaluator and its handoff snapshot were
 * retired with strategy auto-switching (Path C lever proof); only the
 * classifier-skip rule remains.
 */

/**
 * W2d 2.6 — the reliability values at which the DOCUMENTED classifier skip
 * applies (AGENTS.md: "When classifier reliability is 'low', the LLM
 * classifier call is skipped entirely (saves a round-trip)"). Vocabulary
 * mirrors the runtime's tool-relevance gate
 * (`packages/runtime/.../setup/classifier.ts`: "low" AND "skip" bypass).
 */
export const CLASSIFIER_SKIP_RELIABILITIES: readonly string[] = ["low", "skip"];

/** True when the model's classifier reliability mandates skipping the LLM classify round-trip. */
export function shouldSkipClassifierEvaluation(
  classifierReliability: string | undefined,
): boolean {
  return (
    classifierReliability !== undefined &&
    CLASSIFIER_SKIP_RELIABILITIES.includes(classifierReliability)
  );
}
