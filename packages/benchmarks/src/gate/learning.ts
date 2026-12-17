// File: src/gate/learning.ts — the bench gate's learning-evidence read.
//
// One implementation: `@reactive-agents/eval`'s `evaluateLearningEvidence`.
// This file only decides WHEN to call it (the report carries a
// `learningSplit`) and passes the same policy and tier options the bench gate
// used. Its numbers come from eval's tier statistics, which can differ in
// small ways from the bench rows above them on a receipt (no long-horizon
// class split, no per-task veto); the decision is never read from it.
import { evaluateLearningEvidence, type LearningEvidence } from "@reactive-agents/eval";
import type { LiftGateOptions, LiftGateReport, LiftPolicy } from "./types.js";

/**
 * Learner evidence for a gated report, or `undefined` when the report carries
 * no `learningSplit` (the verdict then stays byte-identical).
 *
 * @param report - Gated report (`taskReports` + optional `learningSplit`)
 * @param baselineVariantId - Baseline variant id
 * @param candidateVariantId - Candidate (learner) variant id
 * @param policy - The lift policy the gate scored under
 * @param options - The tier options the gate used (`isTokenFreeTier`)
 * @returns The eval learning-evidence block, or `undefined`
 */
export function learningEvidenceFor(
  report: LiftGateReport,
  baselineVariantId: string,
  candidateVariantId: string,
  policy: LiftPolicy,
  options?: LiftGateOptions,
): LearningEvidence | undefined {
  if (report.learningSplit === undefined) return undefined;
  return evaluateLearningEvidence(
    { taskReports: report.taskReports ?? [] },
    baselineVariantId,
    candidateVariantId,
    report.learningSplit,
    policy,
    options,
  );
}
