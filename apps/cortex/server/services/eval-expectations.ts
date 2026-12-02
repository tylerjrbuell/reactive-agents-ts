/**
 * Expectations of a saved eval case, and the deterministic grader for them. Pure: no I/O.
 *
 * A case pins what a run must do. Each expectation is one check over the facts of a finished run
 * (`RunFacts`): the output text, the tools it called, its iterations and its cost. The names follow
 * the framework's `EvalCase` (`@reactive-agents/eval`): `output-equals` is `expectedOutput`,
 * `tool-called` is `expectedBehavior.shouldUseTool`, `max-iterations` is `expectedBehavior.maxSteps`,
 * `max-cost-usd` is `expectedBehavior.maxCost` and `rubric` is `rubric`. {@link evalSuiteOf} exports a
 * case set in that shape. Text and behavior checks are graded by the framework's own graders
 * (`gradeText`, `gradeBehavior`), so Cortex and `EvalService` agree on every verdict.
 *
 * Verdicts follow the framework's honest-claims rule: a check that cannot be decided is `inconclusive`,
 * never a pass. Across checks, a failed check outranks an undecided one (the case cannot pass either way,
 * and "failed" is the more useful thing to read). A rubric costs a model call, so it is asked only when
 * every deterministic check passed (`skipped` otherwise).
 */
import { gradeBehavior, gradeText, type CheckBreakdown } from "@reactive-agents/eval";

/** One expectation a case holds. `value` text compares after trimming the output. */
export type Expectation =
  | { readonly kind: "output-equals"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "includes"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "excludes"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "regex"; readonly pattern: string; readonly flags?: string }
  | { readonly kind: "tool-called"; readonly tool: string }
  | { readonly kind: "tool-not-called"; readonly tool: string }
  | { readonly kind: "max-iterations"; readonly value: number }
  | { readonly kind: "max-cost-usd"; readonly value: number }
  | { readonly kind: "rubric"; readonly criterion: string };

/** The expectation kinds, in the order the editor offers them. */
export const EXPECTATION_KINDS = [
  "includes",
  "excludes",
  "output-equals",
  "regex",
  "tool-called",
  "tool-not-called",
  "max-iterations",
  "max-cost-usd",
  "rubric",
] as const;
export type ExpectationKind = (typeof EXPECTATION_KINDS)[number];

/** What a finished run offers the grader. */
export interface RunFacts {
  /** The run's final answer, `""` when it produced none. */
  readonly output: string;
  /** Tool names the run called, in order (duplicates kept). */
  readonly toolsCalled: readonly string[];
  readonly iterations: number;
  readonly costUsd: number;
  /** False when a model call had no known price, so `costUsd` is a lower bound. */
  readonly costComplete: boolean;
  /**
   * Whether the run asked the user something. A case run that asks is held at the question and recorded
   * as an error, never graded, so a graded run's value is `false`. Optional so older callers still type.
   */
  readonly askedUser?: boolean;
}

export type CheckVerdict = "pass" | "fail" | "inconclusive" | "skipped";
export type CaseVerdict = "pass" | "fail" | "inconclusive";

/** The outcome of one expectation. `expectation` is stored with it so a result stays readable after the case is edited. */
export interface CheckResult {
  readonly expectation: Expectation;
  readonly verdict: CheckVerdict;
  /** Plain words: what was expected and what was found. */
  readonly detail: string;
}

/** What a rubric judge answers. */
export interface RubricAnswer {
  readonly verdict: "pass" | "fail" | "inconclusive";
  readonly reason: string;
}

/** Most expectations one case holds, and the longest text any one carries. */
export const MAX_EXPECTATIONS = 20;
export const MAX_EXPECTATION_TEXT = 4_000;
export const MAX_REGEX_LENGTH = 500;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown, max = MAX_EXPECTATION_TEXT): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max;

export type ExpectationsCheck =
  | { readonly ok: true; readonly expectations: readonly Expectation[] }
  | { readonly ok: false; readonly error: string };

/** The regex flags a case may use (no `g`/`y`: a grader tests once). */
const SAFE_FLAGS = /^[imsu]*$/;

/**
 * Validate a posted expectations list: known kinds only, bounded text, a regex that compiles, positive
 * limits. A bad entry is refused by position and reason, never dropped, so a typo cannot silently
 * leave a case with fewer checks than the person wrote. Pure.
 */
export function parseExpectations(raw: unknown): ExpectationsCheck {
  if (!Array.isArray(raw)) return { ok: false, error: "expectations must be a list" };
  if (raw.length > MAX_EXPECTATIONS) return { ok: false, error: `A case holds at most ${MAX_EXPECTATIONS} expectations` };
  const out: Expectation[] = [];
  for (const [i, item] of raw.entries()) {
    const at = `Expectation ${i + 1}`;
    if (!isRecord(item)) return { ok: false, error: `${at} is not an object` };
    const ci = item.caseInsensitive === true ? { caseInsensitive: true as const } : {};
    switch (item.kind) {
      case "output-equals":
      case "includes":
      case "excludes":
        if (!nonEmpty(item.value)) return { ok: false, error: `${at}: ${item.kind} needs a non-empty value (at most ${MAX_EXPECTATION_TEXT} characters)` };
        out.push({ kind: item.kind, value: item.value, ...ci });
        break;
      case "regex": {
        if (!nonEmpty(item.pattern, MAX_REGEX_LENGTH)) return { ok: false, error: `${at}: regex needs a pattern (at most ${MAX_REGEX_LENGTH} characters)` };
        const flags = typeof item.flags === "string" ? item.flags : "";
        if (!SAFE_FLAGS.test(flags)) return { ok: false, error: `${at}: regex flags may use only i, m, s and u` };
        try {
          new RegExp(item.pattern, flags);
        } catch (e) {
          return { ok: false, error: `${at}: the regex does not compile (${String(e).replace(/^[A-Za-z]*Error: /, "")})` };
        }
        out.push({ kind: "regex", pattern: item.pattern, ...(flags ? { flags } : {}) });
        break;
      }
      case "tool-called":
      case "tool-not-called":
        if (!nonEmpty(item.tool, 200)) return { ok: false, error: `${at}: ${item.kind} needs a tool name` };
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
        if (!nonEmpty(item.criterion)) return { ok: false, error: `${at}: rubric needs a criterion (a question a reader answers about the output)` };
        out.push({ kind: "rubric", criterion: item.criterion.trim() });
        break;
      default:
        return { ok: false, error: `${at}: unknown kind "${String(item.kind)}"` };
    }
  }
  if (out.length === 0) return { ok: false, error: "A case needs at least one expectation" };
  return { ok: true, expectations: out };
}

const clip = (s: string, n = 80): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const fold = (s: string, ci: boolean | undefined): string => (ci ? s.toLowerCase() : s);

/**
 * Grade one deterministic expectation. A rubric is not decided here (see {@link gradeCase}). Pure.
 *
 * Text and behavior checks are graded by the framework (`gradeText`, `gradeBehavior` from
 * `@reactive-agents/eval`), the one canonical grader; this function only maps a Cortex expectation
 * onto the framework's check and its breakdown line back onto a {@link CheckResult}. Two kinds have no
 * framework check and stay here: `output-equals` and `tool-not-called`.
 */
export function checkExpectation(e: Expectation, facts: RunFacts): CheckResult {
  const result = (verdict: CheckVerdict, detail: string): CheckResult => ({ expectation: e, verdict, detail });
  const fromFramework = (lines: readonly CheckBreakdown[]): CheckResult => {
    const line = lines[0];
    return line ? result(line.verdict, line.detail ?? "") : result("inconclusive", "The framework grader returned no check");
  };
  switch (e.kind) {
    case "output-equals": {
      const same = fold(facts.output.trim(), e.caseInsensitive) === fold(e.value.trim(), e.caseInsensitive);
      return result(same ? "pass" : "fail", same ? "Output equals the expected text" : `Output was "${clip(facts.output.trim())}"`);
    }
    case "includes":
      return fromFramework(gradeText([{ kind: "contains", value: e.value, ...(e.caseInsensitive ? { caseInsensitive: true } : {}) }], facts.output));
    case "excludes":
      return fromFramework(gradeText([{ kind: "not-contains", value: e.value, ...(e.caseInsensitive ? { caseInsensitive: true } : {}) }], facts.output));
    case "regex":
      return fromFramework(gradeText([{ kind: "matches", pattern: e.pattern, ...(e.flags ? { flags: e.flags } : {}) }], facts.output));
    case "tool-called":
      return fromFramework(gradeBehavior({ shouldUseTool: e.tool }, { toolsCalled: facts.toolsCalled }));
    case "tool-not-called": {
      const n = facts.toolsCalled.filter((t) => t === e.tool).length;
      return result(n === 0 ? "pass" : "fail", n === 0 ? `${e.tool} was not called` : `${e.tool} was called ${n} time${n === 1 ? "" : "s"}, which it must not be`);
    }
    case "max-iterations":
      return fromFramework(gradeBehavior({ maxSteps: e.value }, { steps: facts.iterations }));
    case "max-cost-usd": {
      const over = facts.costUsd > e.value;
      // An understated cost that is already over the limit is a certain fail; one under it cannot be trusted.
      if (!facts.costComplete && !over) return result("inconclusive", `Cost is at least $${facts.costUsd.toFixed(4)}: a model call had no known price (limit $${e.value})`);
      return fromFramework(gradeBehavior({ maxCost: e.value }, { costUsd: facts.costUsd }));
    }
    case "rubric":
      return result("inconclusive", "A rubric needs a judge");
  }
}

/** The grade of a whole case. */
export interface CaseGrade {
  readonly verdict: CaseVerdict;
  readonly checks: readonly CheckResult[];
  /** Cost of the rubric judge's calls (0 when none ran or the judge reported no cost). */
  readonly judgeCostUsd: number;
}

/** Asks a rubric: the criterion against the case's task and the run's output. Injected so tests make no model call. */
export type RubricJudge = (input: { readonly task: string; readonly output: string; readonly criterion: string }) => Promise<RubricAnswer & { readonly costUsd?: number }>;

/** Overall verdict of a set of check results: a fail outranks inconclusive, which outranks pass. Skipped checks do not count. */
export function overallVerdict(checks: readonly CheckResult[]): CaseVerdict {
  if (checks.some((c) => c.verdict === "fail")) return "fail";
  if (checks.some((c) => c.verdict === "inconclusive")) return "inconclusive";
  return "pass";
}

/**
 * Grade a case: deterministic checks first, then each rubric only if all of them passed. A judge that
 * throws or cannot decide makes that check `inconclusive`. Without a judge a rubric is `inconclusive`.
 */
export async function gradeCase(
  expectations: readonly Expectation[],
  facts: RunFacts,
  task: string,
  judge: RubricJudge | undefined,
): Promise<CaseGrade> {
  const deterministic = expectations.map((e) => (e.kind === "rubric" ? undefined : checkExpectation(e, facts)));
  const allPassed = deterministic.every((c) => c === undefined || c.verdict === "pass");
  let judgeCostUsd = 0;
  const checks: CheckResult[] = [];
  for (const [i, e] of expectations.entries()) {
    const done = deterministic[i];
    if (done) {
      checks.push(done);
      continue;
    }
    if (e.kind !== "rubric") continue;
    if (!allPassed) {
      checks.push({ expectation: e, verdict: "skipped", detail: "Not asked: a deterministic check did not pass" });
      continue;
    }
    if (!judge) {
      checks.push({ expectation: e, verdict: "inconclusive", detail: "No judge was available to ask this rubric" });
      continue;
    }
    try {
      const answer = await judge({ task, output: facts.output, criterion: e.criterion });
      judgeCostUsd += typeof answer.costUsd === "number" && Number.isFinite(answer.costUsd) ? answer.costUsd : 0;
      checks.push({ expectation: e, verdict: answer.verdict, detail: answer.reason });
    } catch (err) {
      checks.push({ expectation: e, verdict: "inconclusive", detail: `The judge failed: ${clip(String(err), 160)}` });
    }
  }
  return { verdict: overallVerdict(checks), checks, judgeCostUsd };
}

// ── Export as a framework EvalSuite ───────────────────────────────────────────

/** An `EvalCase` as `@reactive-agents/eval` declares it (the fields Cortex fills). */
export interface FrameworkEvalCase {
  readonly id: string;
  readonly name: string;
  readonly input: string;
  readonly expectedOutput?: string;
  readonly expectedBehavior?: { readonly shouldUseTool?: string; readonly maxSteps?: number; readonly maxCost?: number };
  /** A yes/no judgment question (the framework's `noul` rubric): the criterion is the instruction. */
  readonly rubric?: { readonly question: { readonly type: "noul"; readonly instructions: string }; readonly passWhen: { readonly minProbability?: number } };
}

/** An `EvalSuite` as `@reactive-agents/eval` declares it. */
export interface FrameworkEvalSuite {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly dimensions: readonly string[];
  readonly cases: readonly FrameworkEvalCase[];
}

/**
 * A case set in the framework's `EvalSuite` shape, for `EvalService.runSuite` in a script or CI. Only
 * what the framework can express maps (one `shouldUseTool`, the first of each limit, an exact output);
 * `notes` lists what did not, per case, so nothing is dropped without being said. Pure.
 */
export function evalSuiteOf(
  set: { readonly id: string; readonly name: string; readonly description: string },
  cases: readonly { readonly id: string; readonly name: string; readonly task: string; readonly expectations: readonly Expectation[] }[],
): { readonly suite: FrameworkEvalSuite; readonly notes: readonly string[] } {
  const notes: string[] = [];
  const out = cases.map((c): FrameworkEvalCase => {
    let expectedOutput: string | undefined;
    let shouldUseTool: string | undefined;
    let maxSteps: number | undefined;
    let maxCost: number | undefined;
    let rubric: FrameworkEvalCase["rubric"];
    for (const e of c.expectations) {
      if (e.kind === "output-equals" && expectedOutput === undefined && !e.caseInsensitive) expectedOutput = e.value;
      else if (e.kind === "tool-called" && shouldUseTool === undefined) shouldUseTool = e.tool;
      else if (e.kind === "max-iterations" && maxSteps === undefined) maxSteps = e.value;
      else if (e.kind === "max-cost-usd" && maxCost === undefined) maxCost = e.value;
      else if (e.kind === "rubric" && rubric === undefined) rubric = { question: { type: "noul", instructions: e.criterion }, passWhen: {} };
      else notes.push(`${c.name}: "${e.kind}" has no EvalCase field and was left out`);
    }
    const behavior = {
      ...(shouldUseTool !== undefined ? { shouldUseTool } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(maxCost !== undefined ? { maxCost } : {}),
    };
    return {
      id: c.id,
      name: c.name,
      input: c.task,
      ...(expectedOutput !== undefined ? { expectedOutput } : {}),
      ...(Object.keys(behavior).length > 0 ? { expectedBehavior: behavior } : {}),
      ...(rubric ? { rubric } : {}),
    };
  });
  return { suite: { id: set.id, name: set.name, description: set.description, dimensions: [], cases: out }, notes };
}
