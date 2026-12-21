/**
 * Thin, lossless adapter over `@reactive-agents/eval`'s canonical expectation
 * parser, deterministic grader, rubric judge runner, and `EvalCase` compiler
 * (C4 One Instrument).
 *
 * Supports all 10 canonical expectation kinds — the 9 original Cortex kinds
 * plus `structured-output` (deterministic 0-token JSON-Schema / field-check
 * validation) — with zero lossy export drift.
 */
import { Effect } from "effect";
import {
  EXPECTATION_KINDS,
  MAX_EXPECTATIONS,
  MAX_EXPECTATION_TEXT,
  MAX_REGEX_LENGTH,
  compileExpectationsToEvalCase,
  gradeExpectation,
  gradeExpectations,
  gradeExpectationsWithJudge,
  gradeJsonSchema,
  overallExpectationVerdict,
  parseExpectations,
  type CaseVerdict,
  type EvalCase,
  type EvalSuite,
  type Expectation,
  type ExpectationCaseGrade,
  type ExpectationCheckResult,
  type ExpectationCheckVerdict,
  type ExpectationKind,
  type ExpectationRubricAnswer,
  type ExpectationRubricJudge,
  type ExpectationRunFacts,
  type ExpectationsParseResult,
} from "@reactive-agents/eval";

export {
  EXPECTATION_KINDS,
  MAX_EXPECTATIONS,
  MAX_EXPECTATION_TEXT,
  MAX_REGEX_LENGTH,
  compileExpectationsToEvalCase,
  gradeExpectation,
  gradeExpectations,
  gradeExpectationsWithJudge,
  gradeJsonSchema,
  overallExpectationVerdict,
  parseExpectations,
};

export type {
  CaseVerdict,
  Expectation,
  ExpectationKind,
};

/** What a finished run offers the grader (canonical alias of `ExpectationRunFacts`). */
export type RunFacts = ExpectationRunFacts;
export type CheckVerdict = ExpectationCheckVerdict;
export type CheckResult = ExpectationCheckResult;
export type RubricAnswer = ExpectationRubricAnswer;
export type RubricJudge = ExpectationRubricJudge;
export type CaseGrade = ExpectationCaseGrade;
export type ExpectationsCheck = ExpectationsParseResult;

/** Grade one deterministic expectation via `@reactive-agents/eval`'s canonical grader. Pure. */
export function checkExpectation(e: Expectation, facts: RunFacts): CheckResult {
  return gradeExpectation(e, facts);
}

/** Overall verdict across check results: `fail` outranks `inconclusive`, which outranks `pass`. Pure. */
export function overallVerdict(checks: readonly CheckResult[]): CaseVerdict {
  return overallExpectationVerdict(checks);
}

/**
 * Grade a case: deterministic checks first, then each rubric only when all
 * deterministic checks passed. Delegates directly to `@reactive-agents/eval`.
 */
export async function gradeCase(
  expectations: readonly Expectation[],
  facts: RunFacts,
  task: string,
  judge: RubricJudge | undefined,
): Promise<CaseGrade> {
  return Effect.runPromise(gradeExpectationsWithJudge(expectations, facts, task, judge));
}

// ── Lossless export as a framework EvalSuite ──────────────────────────────────

/** An `EvalCase` as `@reactive-agents/eval` declares it. */
export type FrameworkEvalCase = EvalCase;

/** An `EvalSuite` as `@reactive-agents/eval` declares it. */
export type FrameworkEvalSuite = EvalSuite;

/**
 * Compile a Cortex case set losslessly into a framework `EvalSuite` using
 * `@reactive-agents/eval`'s `compileExpectationsToEvalCase`. All 10 expectation
 * kinds (including `includes`, `excludes`, `regex`, `tool-not-called`, and
 * `structured-output`) map without loss; `notes` only lists duplicate single-slot
 * fields (e.g. a second `tool-called` or `rubric`). Pure.
 */
export function evalSuiteOf(
  set: { readonly id: string; readonly name: string; readonly description: string },
  cases: readonly {
    readonly id: string;
    readonly name: string;
    readonly task: string;
    readonly expectations: readonly Expectation[];
  }[],
): { readonly suite: FrameworkEvalSuite; readonly notes: readonly string[] } {
  const notes: string[] = [];
  const out = cases.map((c): FrameworkEvalCase => {
    const compiled = compileExpectationsToEvalCase({
      id: c.id,
      name: c.name,
      input: c.task,
      expectations: c.expectations,
    });
    for (const note of compiled.notes) {
      notes.push(note);
    }
    return compiled.evalCase;
  });
  return {
    suite: {
      id: set.id,
      name: set.name,
      description: set.description,
      dimensions: [],
      cases: out,
    },
    notes,
  };
}
