/**
 * Grades one case that declares `structured` expectations, `expectedBehavior`,
 * `text` checks, a `rubric`, or any mix of them.
 *
 * Order (golden rule 5, deterministic before LLM): structured, behaviour and
 * text checks run first. The rubric is asked only when they all pass or are
 * absent, so a case
 * data already failed costs no judge call. The result is one grade with a
 * per-check breakdown.
 */
import { Effect } from "effect";
import type { JudgmentService } from "@reactive-agents/judgment";
import type { EvalCase } from "../types/eval-case.js";
import type { DimensionScore, EvalResult } from "../types/eval-result.js";
import type { GradeFieldResult } from "../types/structured-expectation.js";
import type { CaseVerdict, CheckBreakdown, RubricVerdict } from "../types/rubric.js";
import type { BehaviorFacts } from "../types/case-checks.js";
import { gradeBehavior, gradeText } from "./behavior.js";
import { gradeStructuredCase } from "./case-grading.js";
import { gradeRubric } from "./rubric.js";

/** Dimension name a rubric case's score is recorded under. */
export const RUBRIC_DIMENSION = "rubric";

/** The case-level outcome of structured and rubric grading. */
export interface CaseGrade {
  readonly scores: DimensionScore[];
  readonly overallScore: number;
  /** True only when every check passed. An `inconclusive` case is not passed. */
  readonly passed: boolean;
  readonly verdict: CaseVerdict;
  readonly fieldResults?: readonly GradeFieldResult[];
  readonly rubric?: RubricVerdict;
  readonly checks: readonly CheckBreakdown[];
  /** Set when the grade is inconclusive. */
  readonly error?: string;
}

/** Dimension name a case's `expectedBehavior` score is recorded under. */
export const BEHAVIOR_DIMENSION = "behavior";

/** Dimension name a case's `text` checks score is recorded under. */
export const TEXT_DIMENSION = "text";

/**
 * Whether a case is graded by data and/or judgment instead of the suite's
 * judge dimensions: it declares `structured`, `rubric`, `expectedBehavior`
 * or `text`.
 */
export const hasCaseGrader = (evalCase: EvalCase): boolean =>
  evalCase.structured !== undefined ||
  evalCase.rubric !== undefined ||
  evalCase.expectedBehavior !== undefined ||
  (evalCase.text !== undefined && evalCase.text.length > 0);

/**
 * Score of one group of deterministic checks: passed over all checks in the
 * group. None when the group is empty, or when it has an inconclusive check
 * and no failure (the case is then inconclusive and has no score to average).
 * A group with a failure is scored even if some checks are inconclusive: the
 * case fails either way, an undecided check counts as not passed (so the score
 * is a lower bound), and the details name the failures and the undecided count.
 */
const groupScore = (dimension: string, checks: readonly CheckBreakdown[]): DimensionScore[] => {
  const failed = checks.filter((c) => c.verdict === "fail");
  const undecided = checks.filter((c) => c.verdict === "inconclusive").length;
  if (checks.length === 0 || (undecided > 0 && failed.length === 0)) return [];
  const passed = checks.filter((c) => c.verdict === "pass").length;
  const failures = failed.map((c) => `${c.check}: ${c.detail ?? "failed"}`).join("; ");
  const summary = `${passed}/${checks.length} checks passed${undecided > 0 ? `, ${undecided} inconclusive` : ""}`;
  return [{ dimension, score: passed / checks.length, details: failures ? `${summary}; ${failures}` : summary }];
};

/** Build the `EvalResult` for a graded case. */
export const gradedResult = (
  evalCase: EvalCase,
  agentConfig: string,
  grade: CaseGrade,
  actualOutput: string,
  run: { readonly latencyMs: number; readonly costUsd: number; readonly tokensUsed: number; readonly stepsExecuted: number },
): EvalResult => ({
  caseId: evalCase.id,
  timestamp: new Date(),
  agentConfig,
  scores: grade.scores,
  overallScore: grade.overallScore,
  actualOutput,
  ...run,
  passed: grade.passed,
  verdict: grade.verdict,
  checks: grade.checks,
  ...(grade.fieldResults !== undefined ? { fieldResults: grade.fieldResults } : {}),
  ...(grade.rubric !== undefined ? { rubric: grade.rubric } : {}),
  ...(grade.error !== undefined ? { error: grade.error } : {}),
});

const mean = (xs: readonly number[]): number => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * Grade a case with `structured`, `expectedBehavior`, `text` and/or `rubric`.
 * `judgment` is the optional service; without it a rubric is `inconclusive`.
 * `facts` is what the run did (tools called, steps, cost) for
 * `expectedBehavior`; a fact it lacks makes the checks that need it
 * `inconclusive`. The rubric is asked only when every deterministic check
 * passed.
 */
export const gradeCase = (
  evalCase: EvalCase,
  actualOutput: string,
  structuredOutput: unknown,
  judgment: JudgmentService["Type"] | undefined,
  facts: BehaviorFacts = {},
): Effect.Effect<CaseGrade> =>
  Effect.gen(function* () {
    const structured =
      evalCase.structured !== undefined ? gradeStructuredCase(evalCase.structured, actualOutput, structuredOutput) : undefined;
    const structuredVerdict: CaseVerdict | undefined =
      structured === undefined ? undefined : structured.error !== undefined ? "inconclusive" : structured.passed ? "pass" : "fail";
    const structuredCheck: CheckBreakdown[] =
      structured === undefined || structuredVerdict === undefined
        ? []
        : [{ check: "structured", verdict: structuredVerdict, ...(structured.error !== undefined ? { detail: structured.error } : {}) }];
    const behaviorChecks = gradeBehavior(evalCase.expectedBehavior, facts);
    const textChecks = gradeText(evalCase.text, actualOutput);
    const deterministic = [...structuredCheck, ...behaviorChecks, ...textChecks];
    const firstUndecided = [...behaviorChecks, ...textChecks].find((c) => c.verdict === "inconclusive");

    const runRubric = evalCase.rubric !== undefined && deterministic.every((c) => c.verdict === "pass");
    const rubric =
      runRubric && evalCase.rubric !== undefined
        ? yield* gradeRubric(
            evalCase.rubric,
            {
              input: evalCase.input,
              ...(evalCase.expectedOutput !== undefined ? { expectedOutput: evalCase.expectedOutput } : {}),
              actualOutput,
            },
            judgment,
          )
        : undefined;

    const scores: DimensionScore[] = [
      ...(structured?.scores ?? []),
      ...groupScore(BEHAVIOR_DIMENSION, behaviorChecks),
      ...groupScore(TEXT_DIMENSION, textChecks),
      ...(rubric !== undefined && rubric.verdict !== "inconclusive" && rubric.score !== undefined
        ? [{
            dimension: RUBRIC_DIMENSION,
            score: rubric.score,
            details: rubric.reason,
            ...(rubric.confidence !== undefined ? { confidence: rubric.confidence } : {}),
          }]
        : []),
    ];
    const checks: CheckBreakdown[] = [
      ...deterministic,
      ...(rubric !== undefined ? [{ check: "rubric" as const, verdict: rubric.verdict, detail: rubric.reason }] : []),
    ];

    // A definite failure outranks an unknown: a case with any failing check
    // fails even when other checks are inconclusive, so a regression suite
    // never hides a known failure behind an undecided check.
    const verdict: CaseVerdict = checks.some((c) => c.verdict === "fail")
      ? "fail"
      : checks.some((c) => c.verdict === "inconclusive")
        ? "inconclusive"
        : "pass";
    // `error` explains an inconclusive grade only; a failed case's undecided
    // checks stay visible in `checks`.
    const error =
      verdict !== "inconclusive"
        ? undefined
        : (structured?.error ??
          (firstUndecided !== undefined ? `${firstUndecided.check} check inconclusive: ${firstUndecided.detail ?? ""}` : undefined) ??
          (rubric?.verdict === "inconclusive" ? `rubric grade inconclusive: ${rubric.reason}` : undefined));

    return {
      scores,
      overallScore: verdict === "inconclusive" ? 0 : mean(scores.map((s) => s.score)),
      passed: verdict === "pass",
      verdict,
      ...(structured !== undefined ? { fieldResults: structured.fieldResults } : {}),
      ...(rubric !== undefined ? { rubric } : {}),
      checks,
      ...(error !== undefined ? { error } : {}),
    };
  });
