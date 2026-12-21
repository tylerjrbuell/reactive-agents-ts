// Eval case expectations (`services/eval-expectations.ts`): validation, each deterministic check, the
// order graded in (deterministic before any model call), and the export to a framework `EvalSuite`.
import { describe, expect, it } from "bun:test";
import {
  checkExpectation,
  evalSuiteOf,
  gradeCase,
  overallVerdict,
  parseExpectations,
  type Expectation,
  type RubricJudge,
  type RunFacts,
} from "../services/eval-expectations.js";
import { parseRubricReply } from "../services/eval-rubric-judge.js";

const FACTS: RunFacts = { output: "The answer is 42.", toolsCalled: ["web-search", "web-search", "file-write"], iterations: 3, costUsd: 0.012, costComplete: true };

describe("parseExpectations", () => {
  it("accepts every kind and trims what it keeps", () => {
    const r = parseExpectations([
      { kind: "includes", value: "42", caseInsensitive: true },
      { kind: "excludes", value: "sorry" },
      { kind: "output-equals", value: "The answer is 42." },
      { kind: "regex", pattern: "\\d+", flags: "i" },
      { kind: "tool-called", tool: " web-search " },
      { kind: "tool-not-called", tool: "shell-execute" },
      { kind: "max-iterations", value: 5 },
      { kind: "max-cost-usd", value: 0.05 },
      { kind: "rubric", criterion: " Is it polite? " },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.expectations).toHaveLength(9);
      expect(r.expectations[4]).toEqual({ kind: "tool-called", tool: "web-search" });
      expect(r.expectations[8]).toEqual({ kind: "rubric", criterion: "Is it polite?" });
    }
  });

  it("refuses an empty list, an unknown kind, a bad regex, bad limits and an over-long list, naming the entry", () => {
    const bad = (raw: unknown): string => {
      const r = parseExpectations(raw);
      return r.ok ? "" : r.error;
    };
    expect(bad([])).toContain("at least one");
    expect(bad("x")).toContain("list");
    expect(bad([{ kind: "nope" }])).toContain('Expectation 1: unknown kind "nope"');
    expect(bad([{ kind: "includes", value: "" }])).toContain("non-empty");
    expect(bad([{ kind: "includes", value: "a" }, { kind: "regex", pattern: "(" }])).toContain("Expectation 2");
    expect(bad([{ kind: "regex", pattern: "a", flags: "g" }])).toContain("flags");
    expect(bad([{ kind: "max-iterations", value: 0 }])).toContain("whole number");
    expect(bad([{ kind: "max-iterations", value: 2.5 }])).toContain("whole number");
    expect(bad([{ kind: "max-cost-usd", value: -1 }])).toContain("max-cost-usd");
    expect(bad(Array.from({ length: 21 }, () => ({ kind: "includes", value: "x" })))).toContain("at most 20");
  });
});

describe("checkExpectation", () => {
  const verdict = (e: Expectation, f: RunFacts = FACTS) => checkExpectation(e, f).verdict;

  it("grades output text checks", () => {
    expect(verdict({ kind: "includes", value: "42" })).toBe("pass");
    expect(verdict({ kind: "includes", value: "THE ANSWER" })).toBe("fail");
    expect(verdict({ kind: "includes", value: "THE ANSWER", caseInsensitive: true })).toBe("pass");
    expect(verdict({ kind: "excludes", value: "sorry" })).toBe("pass");
    expect(verdict({ kind: "excludes", value: "answer" })).toBe("fail");
    expect(verdict({ kind: "output-equals", value: "  The answer is 42.  " })).toBe("pass");
    expect(verdict({ kind: "output-equals", value: "The answer is 41." })).toBe("fail");
    expect(verdict({ kind: "regex", pattern: "is \\d+" })).toBe("pass");
    expect(verdict({ kind: "regex", pattern: "^42" })).toBe("fail");
  });

  it("is inconclusive, never a pass, for a regex that cannot compile (an old or hand-edited case)", () => {
    expect(verdict({ kind: "regex", pattern: "(" })).toBe("inconclusive");
  });

  it("grades tool use, iterations and cost, with the limit inclusive", () => {
    expect(verdict({ kind: "tool-called", tool: "web-search" })).toBe("pass");
    expect(checkExpectation({ kind: "tool-called", tool: "web-search" }, FACTS).detail).toContain("2 times");
    expect(verdict({ kind: "tool-called", tool: "shell-execute" })).toBe("fail");
    expect(verdict({ kind: "tool-not-called", tool: "shell-execute" })).toBe("pass");
    expect(verdict({ kind: "tool-not-called", tool: "file-write" })).toBe("fail");
    expect(verdict({ kind: "max-iterations", value: 3 })).toBe("pass");
    expect(verdict({ kind: "max-iterations", value: 2 })).toBe("fail");
    expect(verdict({ kind: "max-cost-usd", value: 0.012 })).toBe("pass");
    expect(verdict({ kind: "max-cost-usd", value: 0.01 })).toBe("fail");
  });

  it("grades through the framework graders: their wording and their inconclusive rules reach the chip", () => {
    // `gradeBehavior` names what was called when the wanted tool was not.
    expect(checkExpectation({ kind: "tool-called", tool: "shell-execute" }, FACTS).detail).toContain("(called: web-search, web-search, file-write)");
    // `gradeText` quotes the checked value with JSON.stringify.
    expect(checkExpectation({ kind: "includes", value: "42" }, FACTS).detail).toBe('output contains "42"');
    // `gradeText` reports a bad pattern as inconclusive with the engine's reason.
    expect(checkExpectation({ kind: "regex", pattern: "(" }, FACTS).detail).not.toContain("does not compile");
  });

  it("does not trust a cost that is only a lower bound unless it is already over the limit", () => {
    const partial: RunFacts = { ...FACTS, costComplete: false };
    expect(verdict({ kind: "max-cost-usd", value: 1 }, partial)).toBe("inconclusive");
    expect(verdict({ kind: "max-cost-usd", value: 0.001 }, partial)).toBe("fail");
  });
});

describe("gradeCase", () => {
  const judgeSaying = (verdict: "pass" | "fail" | "inconclusive", calls: string[] = []): RubricJudge => async ({ criterion }) => {
    calls.push(criterion);
    return { verdict, reason: `judged ${verdict}`, costUsd: 0.002 };
  };

  it("passes when every check passes and counts the judge's cost", async () => {
    const calls: string[] = [];
    const g = await gradeCase([{ kind: "includes", value: "42" }, { kind: "rubric", criterion: "Is it right?" }], FACTS, "task", judgeSaying("pass", calls));
    expect(g.verdict).toBe("pass");
    expect(calls).toEqual(["Is it right?"]);
    expect(g.judgeCostUsd).toBe(0.002);
    expect(g.checks.map((c) => c.verdict)).toEqual(["pass", "pass"]);
  });

  it("asks no rubric when a deterministic check failed (no model call is spent on a case that cannot pass)", async () => {
    const calls: string[] = [];
    const g = await gradeCase([{ kind: "includes", value: "nope" }, { kind: "rubric", criterion: "Is it right?" }], FACTS, "task", judgeSaying("pass", calls));
    expect(calls).toEqual([]);
    expect(g.verdict).toBe("fail");
    expect(g.checks[1]).toMatchObject({ verdict: "skipped" });
  });

  it("is inconclusive without a judge, when the judge cannot decide, and when it throws; never a pass", async () => {
    const rubric: Expectation = { kind: "rubric", criterion: "c" };
    expect((await gradeCase([rubric], FACTS, "t", undefined)).verdict).toBe("inconclusive");
    expect((await gradeCase([rubric], FACTS, "t", judgeSaying("inconclusive"))).verdict).toBe("inconclusive");
    const throwing: RubricJudge = async () => {
      throw new Error("model offline");
    };
    const g = await gradeCase([rubric], FACTS, "t", throwing);
    expect(g.verdict).toBe("inconclusive");
    expect(g.checks[0]?.detail).toContain("model offline");
  });

  it("lets a failed check outrank an undecided one", () => {
    const e: Expectation = { kind: "includes", value: "x" };
    expect(overallVerdict([{ expectation: e, verdict: "inconclusive", detail: "" }, { expectation: e, verdict: "fail", detail: "" }])).toBe("fail");
    expect(overallVerdict([{ expectation: e, verdict: "skipped", detail: "" }, { expectation: e, verdict: "pass", detail: "" }])).toBe("pass");
  });
});

describe("parseRubricReply", () => {
  it("decides only on exactly one of pass / fail", () => {
    expect(parseRubricReply("pass").verdict).toBe("pass");
    expect(parseRubricReply("Fail.").verdict).toBe("fail");
    expect(parseRubricReply("It would pass, but it might fail").verdict).toBe("inconclusive");
    expect(parseRubricReply("").verdict).toBe("inconclusive");
    expect(parseRubricReply("compass").verdict).toBe("inconclusive");
  });
});

describe("evalSuiteOf", () => {
  it("maps what the framework's EvalCase can express and says what it left out", () => {
    const { suite, notes } = evalSuiteOf(
      { id: "es1", name: "Smoke", description: "d" },
      [
        {
          id: "c1",
          name: "Case one",
          task: "Do it",
          expectations: [
            { kind: "output-equals", value: "ok" },
            { kind: "tool-called", tool: "web-search" },
            { kind: "max-iterations", value: 4 },
            { kind: "max-cost-usd", value: 0.1 },
            { kind: "rubric", criterion: "Polite?" },
            { kind: "includes", value: "ok" },
            { kind: "tool-called", tool: "second-tool" },
          ],
        },
      ],
    );
    expect(suite.cases[0]).toMatchObject({
      id: "c1",
      name: "Case one",
      input: "Do it",
      expectedOutput: "ok",
      expectedBehavior: { shouldUseTool: "web-search", maxSteps: 4, maxCost: 0.1 },
      text: [
        { kind: "equals", value: "ok" },
        { kind: "contains", value: "ok" },
      ],
      rubric: { question: { type: "noul", instructions: "Polite?" }, passWhen: {} },
    });
    expect(notes).toEqual(['Case one: extra "tool-called" (second-tool) exceeds single EvalCase.expectedBehavior.shouldUseTool slot']);
  });
});
