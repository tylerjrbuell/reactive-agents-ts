/**
 * Canonical expectation parser, deterministic grader, judge runner, and
 * lossless `EvalCase` compiler for `@reactive-agents/eval` (C4 One Instrument).
 */
import { Effect, Either } from "effect";
import type { ExpectedBehavior, TextCheck } from "../types/case-checks.js";
import type { EvalCase } from "../types/eval-case.js";
import {
  MAX_EXPECTATIONS,
  MAX_EXPECTATION_TEXT,
  MAX_REGEX_LENGTH,
  type Expectation,
  type ExpectationCaseGrade,
  type ExpectationCheckResult,
  type ExpectationCheckVerdict,
  type ExpectationRubricJudge,
  type ExpectationRunFacts,
  type ExpectationsParseResult,
} from "../types/expectation.js";
import type { CheckBreakdown } from "../types/rubric.js";
import type { StructuredExpectation } from "../types/structured-expectation.js";
import { gradeBehavior, gradeText } from "./behavior.js";
import { isRecord } from "./json.js";
import { gradeOutput } from "./structured.js";

const SAFE_FLAGS = /^[imsu]*$/;
const nonEmpty = (v: unknown, max = MAX_EXPECTATION_TEXT): v is string =>
  typeof v === "string" && v.trim() !== "" && v.length <= max;
const clip = (s: string, n = 160): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Validate an untrusted expectations payload. Rejects unknown kinds, unsafe
 * regex flags (`g`/`y`), invalid patterns, out-of-range limits, and empty lists.
 */
export const parseExpectations = (raw: unknown): ExpectationsParseResult => {
  if (!Array.isArray(raw)) return { ok: false, error: "expectations must be a list" };
  if (raw.length > MAX_EXPECTATIONS) {
    return { ok: false, error: `A case holds at most ${MAX_EXPECTATIONS} expectations` };
  }
  const out: Expectation[] = [];
  for (const [i, item] of raw.entries()) {
    const at = `Expectation ${i + 1}`;
    if (!isRecord(item)) return { ok: false, error: `${at} is not an object` };
    const ci = item.caseInsensitive === true ? { caseInsensitive: true as const } : {};
    switch (item.kind) {
      case "output-equals":
      case "includes":
      case "excludes":
        if (!nonEmpty(item.value)) {
          return { ok: false, error: `${at}: ${item.kind} needs a non-empty value (at most ${MAX_EXPECTATION_TEXT} characters)` };
        }
        out.push({ kind: item.kind, value: item.value, ...ci });
        break;
      case "regex": {
        if (!nonEmpty(item.pattern, MAX_REGEX_LENGTH)) {
          return { ok: false, error: `${at}: regex needs a pattern (at most ${MAX_REGEX_LENGTH} characters)` };
        }
        const pattern = item.pattern;
        const flags = typeof item.flags === "string" ? item.flags : "";
        if (!SAFE_FLAGS.test(flags)) {
          return { ok: false, error: `${at}: regex flags may use only i, m, s and u` };
        }
        const compiled = Either.try(() => new RegExp(pattern, flags));
        if (Either.isLeft(compiled)) {
          return { ok: false, error: `${at}: the regex does not compile (${String(compiled.left).replace(/^[A-Za-z]*Error: /, "")})` };
        }
        out.push({ kind: "regex", pattern, ...(flags ? { flags } : {}) });
        break;
      }
      case "tool-called":
      case "tool-not-called":
        if (!nonEmpty(item.tool, 200)) {
          return { ok: false, error: `${at}: ${item.kind} needs a tool name` };
        }
        out.push({ kind: item.kind, tool: item.tool.trim() });
        break;
      case "max-iterations":
        if (typeof item.value !== "number" || !Number.isInteger(item.value) || item.value < 1 || item.value > 1_000) {
          return { ok: false, error: `${at}: max-iterations must be a whole number from 1 to 1000` };
        }
        out.push({ kind: "max-iterations", value: item.value });
        break;
      case "max-cost-usd":
        if (typeof item.value !== "number" || !Number.isFinite(item.value) || item.value < 0 || item.value > 10_000) {
          return { ok: false, error: `${at}: max-cost-usd must be a number from 0 to 10000` };
        }
        out.push({ kind: "max-cost-usd", value: item.value });
        break;
      case "rubric":
        if (!nonEmpty(item.criterion)) {
          return { ok: false, error: `${at}: rubric needs a criterion (a question a reader answers about the output)` };
        }
        out.push({ kind: "rubric", criterion: item.criterion.trim() });
        break;
      case "structured-output": {
        const hasSchema = isRecord(item.jsonSchema);
        const hasFields = Object.hasOwn(item, "fields") && item.fields !== undefined;
        const hasChecks = Array.isArray(item.checks) && item.checks.length > 0;
        if (!hasSchema && !hasFields && !hasChecks) {
          return { ok: false, error: `${at}: structured-output needs jsonSchema, fields, or checks` };
        }
        out.push({
          kind: "structured-output",
          ...(hasSchema ? { jsonSchema: item.jsonSchema as Record<string, unknown> } : {}),
          ...(hasFields ? { fields: item.fields } : {}),
          ...(hasChecks ? { checks: item.checks as StructuredExpectation["checks"] } : {}),
          ...(typeof item.numericTolerance === "number" ? { numericTolerance: item.numericTolerance } : {}),
        });
        break;
      }
      default:
        return { ok: false, error: `${at}: unknown kind "${String(item.kind)}"` };
    }
  }
  if (out.length === 0) return { ok: false, error: "A case needs at least one expectation" };
  return { ok: true, expectations: out };
};

const fromBreakdown = (
  expectation: Expectation,
  lines: readonly CheckBreakdown[],
): ExpectationCheckResult => {
  const line = lines[0];
  return line
    ? { expectation, verdict: line.verdict, detail: line.detail ?? "" }
    : { expectation, verdict: "inconclusive", detail: "The grader returned no check" };
};

/**
 * Grade one expectation deterministically (0 LLM tokens). Delegates directly
 * to `gradeText`, `gradeBehavior`, and `gradeOutput` so every consumer shares
 * one canonical instrument. A `rubric` returns `inconclusive` here.
 */
export const gradeExpectation = (
  expectation: Expectation,
  facts: ExpectationRunFacts,
): ExpectationCheckResult => {
  switch (expectation.kind) {
    case "output-equals":
      return fromBreakdown(
        expectation,
        gradeText(
          [{ kind: "equals", value: expectation.value, ...(expectation.caseInsensitive ? { caseInsensitive: true } : {}) }],
          facts.output,
        ),
      );
    case "includes":
      return fromBreakdown(
        expectation,
        gradeText(
          [{ kind: "contains", value: expectation.value, ...(expectation.caseInsensitive ? { caseInsensitive: true } : {}) }],
          facts.output,
        ),
      );
    case "excludes":
      return fromBreakdown(
        expectation,
        gradeText(
          [{ kind: "not-contains", value: expectation.value, ...(expectation.caseInsensitive ? { caseInsensitive: true } : {}) }],
          facts.output,
        ),
      );
    case "regex":
      return fromBreakdown(
        expectation,
        gradeText(
          [{ kind: "matches", pattern: expectation.pattern, ...(expectation.flags ? { flags: expectation.flags } : {}) }],
          facts.output,
        ),
      );
    case "tool-called":
      return fromBreakdown(
        expectation,
        gradeBehavior({ shouldUseTool: expectation.tool }, { toolsCalled: facts.toolsCalled }),
      );
    case "tool-not-called":
      return fromBreakdown(
        expectation,
        gradeBehavior({ shouldNotUseTool: expectation.tool }, { toolsCalled: facts.toolsCalled }),
      );
    case "max-iterations":
      return fromBreakdown(
        expectation,
        gradeBehavior({ maxSteps: expectation.value }, { steps: facts.iterations }),
      );
    case "max-cost-usd":
      return fromBreakdown(
        expectation,
        gradeBehavior(
          { maxCost: expectation.value },
          { costUsd: facts.costUsd, costComplete: facts.costComplete },
        ),
      );
    case "structured-output": {
      const structured: StructuredExpectation = {
        ...(expectation.jsonSchema !== undefined ? { jsonSchema: expectation.jsonSchema } : {}),
        ...(expectation.fields !== undefined ? { fields: expectation.fields } : {}),
        ...(expectation.checks !== undefined ? { checks: expectation.checks } : {}),
        ...(expectation.numericTolerance !== undefined ? { numericTolerance: expectation.numericTolerance } : {}),
      };
      const grade = gradeOutput(structured, facts.output, facts.structuredOutput);
      const verdict: ExpectationCheckVerdict = grade.verdict;
      if (verdict === "pass") {
        return { expectation, verdict: "pass", detail: `${grade.passed}/${grade.passed} structured checks passed` };
      }
      const issues = grade.fields
        .filter((f) => f.outcome !== "pass")
        .map((f) => `${f.path || "(root)"}: ${f.reason}`)
        .join("; ");
      return { expectation, verdict, detail: issues || "structured output check produced no issues" };
    }
    case "rubric":
      return { expectation, verdict: "inconclusive", detail: "A rubric needs a judge" };
  }
};

/** Overall verdict across check results: `fail` outranks `inconclusive`, which outranks `pass`. */
export const overallExpectationVerdict = (
  checks: readonly ExpectationCheckResult[],
): "pass" | "fail" | "inconclusive" => {
  if (checks.some((c) => c.verdict === "fail")) return "fail";
  if (checks.some((c) => c.verdict === "inconclusive")) return "inconclusive";
  return "pass";
};

/** Pure synchronous grading of all expectations (no judge calls). */
export const gradeExpectations = (
  expectations: readonly Expectation[],
  facts: ExpectationRunFacts,
): readonly ExpectationCheckResult[] => expectations.map((e) => gradeExpectation(e, facts));

/**
 * Grade all expectations with deterministic checks first, then each `rubric`
 * only when every deterministic check passed (`skipped` otherwise).
 */
export const gradeExpectationsWithJudge = (
  expectations: readonly Expectation[],
  facts: ExpectationRunFacts,
  task: string,
  judge: ExpectationRubricJudge | undefined,
): Effect.Effect<ExpectationCaseGrade> =>
  Effect.gen(function* () {
    const deterministic = expectations.map((e) => (e.kind === "rubric" ? undefined : gradeExpectation(e, facts)));
    const allPassed = deterministic.every((c) => c === undefined || c.verdict === "pass");
    let judgeCostUsd = 0;
    const checks: ExpectationCheckResult[] = [];

    for (const [i, e] of expectations.entries()) {
      const done = deterministic[i];
      if (done !== undefined) {
        checks.push(done);
        continue;
      }
      if (e.kind !== "rubric") continue;
      if (!allPassed) {
        checks.push({ expectation: e, verdict: "skipped", detail: "Not asked: a deterministic check did not pass" });
        continue;
      }
      if (judge === undefined) {
        checks.push({ expectation: e, verdict: "inconclusive", detail: "No judge was available to ask this rubric" });
        continue;
      }
      const answer = yield* Effect.tryPromise({
        try: () => judge({ task, output: facts.output, criterion: e.criterion }),
        catch: (err) => err,
      }).pipe(
        Effect.match({
          onSuccess: (a) => {
            judgeCostUsd += typeof a.costUsd === "number" && Number.isFinite(a.costUsd) ? a.costUsd : 0;
            return { expectation: e, verdict: a.verdict, detail: a.reason } satisfies ExpectationCheckResult;
          },
          onFailure: (err) =>
            ({
              expectation: e,
              verdict: "inconclusive",
              detail: `The judge failed: ${clip(String(err), 160)}`,
            }) satisfies ExpectationCheckResult,
        }),
      );
      checks.push(answer);
    }

    return { verdict: overallExpectationVerdict(checks), checks, judgeCostUsd };
  });

/**
 * Compile a canonical expectations list into an `EvalCase`. Reports any
 * duplicate single-slot fields (e.g. a second `tool-called` or `rubric`) in
 * `notes` so nothing is silently dropped.
 */
export const compileExpectationsToEvalCase = (input: {
  readonly id: string;
  readonly name: string;
  readonly input: string;
  readonly expectations: readonly Expectation[];
  readonly tags?: readonly string[];
}): { readonly evalCase: EvalCase; readonly notes: readonly string[] } => {
  const notes: string[] = [];
  let expectedOutput: string | undefined;
  let shouldUseTool: string | undefined;
  let shouldNotUseTool: string | undefined;
  let maxSteps: number | undefined;
  let maxCost: number | undefined;
  let rubric: EvalCase["rubric"];
  let structured: StructuredExpectation | undefined;
  const text: TextCheck[] = [];

  for (const e of input.expectations) {
    switch (e.kind) {
      case "output-equals":
        if (expectedOutput === undefined && !e.caseInsensitive) expectedOutput = e.value;
        text.push({ kind: "equals", value: e.value, ...(e.caseInsensitive ? { caseInsensitive: true } : {}) });
        break;
      case "includes":
        text.push({ kind: "contains", value: e.value, ...(e.caseInsensitive ? { caseInsensitive: true } : {}) });
        break;
      case "excludes":
        text.push({ kind: "not-contains", value: e.value, ...(e.caseInsensitive ? { caseInsensitive: true } : {}) });
        break;
      case "regex":
        text.push({ kind: "matches", pattern: e.pattern, ...(e.flags ? { flags: e.flags } : {}) });
        break;
      case "tool-called":
        if (shouldUseTool === undefined) shouldUseTool = e.tool;
        else notes.push(`${input.name}: extra "tool-called" (${e.tool}) exceeds single EvalCase.expectedBehavior.shouldUseTool slot`);
        break;
      case "tool-not-called":
        if (shouldNotUseTool === undefined) shouldNotUseTool = e.tool;
        else notes.push(`${input.name}: extra "tool-not-called" (${e.tool}) exceeds single EvalCase.expectedBehavior.shouldNotUseTool slot`);
        break;
      case "max-iterations":
        if (maxSteps === undefined) maxSteps = e.value;
        else notes.push(`${input.name}: extra "max-iterations" (${e.value}) ignored after first limit`);
        break;
      case "max-cost-usd":
        if (maxCost === undefined) maxCost = e.value;
        else notes.push(`${input.name}: extra "max-cost-usd" (${e.value}) ignored after first limit`);
        break;
      case "rubric":
        if (rubric === undefined) rubric = { question: { type: "noul", instructions: e.criterion }, passWhen: {} };
        else notes.push(`${input.name}: extra "rubric" exceeds single EvalCase.rubric slot`);
        break;
      case "structured-output":
        if (structured === undefined) {
          structured = {
            ...(e.jsonSchema !== undefined ? { jsonSchema: e.jsonSchema } : {}),
            ...(e.fields !== undefined ? { fields: e.fields } : {}),
            ...(e.checks !== undefined ? { checks: e.checks } : {}),
            ...(e.numericTolerance !== undefined ? { numericTolerance: e.numericTolerance } : {}),
          };
        } else {
          notes.push(`${input.name}: extra "structured-output" exceeds single EvalCase.structured slot`);
        }
        break;
    }
  }

  const behavior: ExpectedBehavior = {
    ...(shouldUseTool !== undefined ? { shouldUseTool } : {}),
    ...(shouldNotUseTool !== undefined ? { shouldNotUseTool } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxCost !== undefined ? { maxCost } : {}),
  };

  return {
    evalCase: {
      id: input.id,
      name: input.name,
      input: input.input,
      ...(expectedOutput !== undefined ? { expectedOutput } : {}),
      ...(Object.keys(behavior).length > 0 ? { expectedBehavior: behavior } : {}),
      ...(text.length > 0 ? { text } : {}),
      ...(structured !== undefined ? { structured } : {}),
      ...(rubric !== undefined ? { rubric } : {}),
      ...(input.tags !== undefined ? { tags: [...input.tags] } : {}),
    },
    notes,
  };
};
