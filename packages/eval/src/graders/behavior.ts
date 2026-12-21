/**
 * Deterministic graders for `EvalCase.expectedBehavior` (from the facts of a
 * finished run) and `EvalCase.text` (over its final text). Pure: no LLM, no
 * Effect context. A check whose fact is missing or whose pattern is invalid
 * is `inconclusive`, never a guessed pass.
 */
import type { BehaviorFacts, ExpectedBehavior, TextCheck } from "../types/case-checks.js";
import type { CheckBreakdown } from "../types/rubric.js";
import { runFieldCheck } from "./field-checks.js";

const line = (check: CheckBreakdown["check"], verdict: CheckBreakdown["verdict"], detail: string): CheckBreakdown => ({
  check,
  verdict,
  detail,
});

const times = (n: number): string => `${n} time${n === 1 ? "" : "s"}`;

/**
 * Grade `expected` against what the run did. One check per declared field,
 * in the order `shouldUseTool`, `shouldAskUser`, `maxSteps`, `maxCost`. Limits
 * are inclusive. Returns `[]` when nothing is declared.
 */
export const gradeBehavior = (expected: ExpectedBehavior | undefined, facts: BehaviorFacts): CheckBreakdown[] => {
  if (expected === undefined) return [];
  const checks: CheckBreakdown[] = [];
  const { shouldUseTool, shouldNotUseTool, shouldAskUser, maxSteps, maxCost } = expected;

  if (shouldUseTool !== undefined) {
    if (facts.toolsCalled === undefined) {
      checks.push(line("shouldUseTool", "inconclusive", `cannot tell whether ${shouldUseTool} was called: the runner reported no toolsCalled`));
    } else {
      const n = facts.toolsCalled.filter((t) => t === shouldUseTool).length;
      checks.push(
        n > 0
          ? line("shouldUseTool", "pass", `${shouldUseTool} was called ${times(n)}`)
          : line("shouldUseTool", "fail", `${shouldUseTool} was never called (called: ${facts.toolsCalled.join(", ") || "none"})`),
      );
    }
  }

  if (shouldNotUseTool !== undefined) {
    if (facts.toolsCalled === undefined) {
      checks.push(line("shouldNotUseTool", "inconclusive", `cannot tell whether ${shouldNotUseTool} was called: the runner reported no toolsCalled`));
    } else {
      const n = facts.toolsCalled.filter((t) => t === shouldNotUseTool).length;
      checks.push(
        n === 0
          ? line("shouldNotUseTool", "pass", `${shouldNotUseTool} was not called`)
          : line("shouldNotUseTool", "fail", `${shouldNotUseTool} was called ${times(n)}, which it must not be`),
      );
    }
  }

  if (shouldAskUser !== undefined) {
    const want = shouldAskUser ? "ask the user" : "not ask the user";
    if (facts.askedUser === undefined) {
      checks.push(line("shouldAskUser", "inconclusive", `expected the run to ${want}, but the runner reported no askedUser`));
    } else {
      checks.push(
        facts.askedUser === shouldAskUser
          ? line("shouldAskUser", "pass", facts.askedUser ? "the run asked the user" : "the run did not ask the user")
          : line("shouldAskUser", "fail", `expected the run to ${want}, but it ${facts.askedUser ? "did" : "did not"}`),
      );
    }
  }

  if (maxSteps !== undefined) {
    if (facts.steps === undefined) {
      checks.push(line("maxSteps", "inconclusive", `limit ${maxSteps} steps, but the runner reported no stepsExecuted`));
    } else {
      checks.push(line("maxSteps", facts.steps <= maxSteps ? "pass" : "fail", `${facts.steps} steps (limit ${maxSteps})`));
    }
  }

  if (maxCost !== undefined) {
    if (facts.costUsd === undefined) {
      checks.push(line("maxCost", "inconclusive", `limit $${maxCost}, but the runner reported no costUsd`));
    } else if (facts.costComplete === false && facts.costUsd <= maxCost) {
      checks.push(
        line(
          "maxCost",
          "inconclusive",
          `cost is at least $${facts.costUsd.toFixed(4)}: a model call had no known price (limit $${maxCost})`,
        ),
      );
    } else {
      checks.push(line("maxCost", facts.costUsd <= maxCost ? "pass" : "fail", `$${facts.costUsd} spent (limit $${maxCost})`));
    }
  }

  return checks;
};

const clip = (s: string, n = 80): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const fold = (s: string, ci: boolean | undefined): string => (ci ? s.toLowerCase() : s);

/**
 * Grade free-text checks over `actualOutput`, one check each, in order.
 * Uses the same `contains` and `matches` rules as `structured` checks; an
 * invalid regular expression is `inconclusive`.
 */
export const gradeText = (checks: readonly TextCheck[] | undefined, actualOutput: string): CheckBreakdown[] =>
  (checks ?? []).map((check) => {
    switch (check.kind) {
      case "equals": {
        const same = fold(actualOutput.trim(), check.caseInsensitive) === fold(check.value.trim(), check.caseInsensitive);
        return line("equals", same ? "pass" : "fail", same ? "output equals the expected text" : `output was "${clip(actualOutput.trim())}"`);
      }
      case "contains":
      case "not-contains": {
        const r = runFieldCheck(actualOutput, {
          kind: "contains",
          path: "",
          value: check.value,
          ...(check.caseInsensitive !== undefined ? { caseInsensitive: check.caseInsensitive } : {}),
        });
        const hit = r.outcome === "pass";
        const pass = check.kind === "contains" ? hit : !hit;
        return line(check.kind, pass ? "pass" : "fail", `output ${hit ? "contains" : "does not contain"} ${JSON.stringify(check.value)}`);
      }
      case "matches": {
        const r = runFieldCheck(actualOutput, {
          kind: "matches",
          path: "",
          pattern: check.pattern,
          ...(check.flags !== undefined ? { flags: check.flags } : {}),
        });
        return r.outcome === "invalid"
          ? line("matches", "inconclusive", r.reason)
          : line("matches", r.outcome, `output ${r.reason}`);
      }
    }
  });
