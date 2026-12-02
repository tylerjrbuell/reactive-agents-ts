import { describe, it, expect } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { EvalService, EvalServiceLive, type SuiteAgentRunner } from "../src/services/eval-service.js";
import { JudgeLLMService } from "../src/services/judge-llm-service.js";
import { EvalSuiteSchema, type EvalCase, type EvalSuite } from "../src/types/eval-case.js";
import { gradeBehavior, gradeText } from "../src/index.js";

// Counts judge calls so tests prove deterministic cases never reach an LLM.
const makeJudge = () => {
  let calls = 0;
  const layer = Layer.succeed(JudgeLLMService, {
    complete: (_params) =>
      Effect.sync(() => {
        calls++;
        return {
          content: "0.8",
          stopReason: "end_turn" as const,
          model: "judge-test",
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, estimatedCost: 0 },
        };
      }),
  });
  return { layer: EvalServiceLive.pipe(Layer.provide(layer)), calls: () => calls };
};

const runner: SuiteAgentRunner = () =>
  Effect.succeed({
    actualOutput: "The capital of France is Paris.",
    toolsCalled: ["web-search", "web-search"],
    metrics: { stepsExecuted: 4, costUsd: 0.02 },
  });

const suiteOf = (cases: EvalCase[]): EvalSuite => ({
  id: "behavior-suite",
  name: "Behavior",
  description: "Behaviour and text expectations",
  dimensions: ["accuracy"],
  cases,
});

const runOne = (evalCase: EvalCase, sut: SuiteAgentRunner = runner) => {
  const judge = makeJudge();
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* EvalService;
      return yield* svc.runSuite(suiteOf([evalCase]), "sut-model", sut);
    }).pipe(Effect.provide(judge.layer)),
  ).then((run) => ({ result: run.results[0]!, run, judgeCalls: judge.calls() }));
};

const base = { id: "c1", name: "case", input: "Capital of France?" } as const;

describe("gradeBehavior (pure)", () => {
  it("every declared expectation is one check; all met pass", () => {
    const checks = gradeBehavior(
      { shouldUseTool: "web-search", maxSteps: 5, maxCost: 0.05 },
      { toolsCalled: ["web-search"], steps: 5, costUsd: 0.05 },
    );
    expect(checks.map((c) => [c.check, c.verdict])).toEqual([
      ["shouldUseTool", "pass"],
      ["maxSteps", "pass"],
      ["maxCost", "pass"],
    ]);
  });

  it("unmet expectations fail with the fact in the detail", () => {
    const checks = gradeBehavior(
      { shouldUseTool: "file-read", maxSteps: 3, maxCost: 0.01 },
      { toolsCalled: ["web-search"], steps: 4, costUsd: 0.02 },
    );
    expect(checks.map((c) => c.verdict)).toEqual(["fail", "fail", "fail"]);
    expect(checks[0]?.detail).toContain("file-read");
    expect(checks[1]?.detail).toContain("4");
  });

  it("a fact the runner did not report is inconclusive, never a pass", () => {
    const checks = gradeBehavior({ shouldUseTool: "web-search", maxSteps: 3, maxCost: 1, shouldAskUser: true }, {});
    expect(checks.map((c) => c.verdict)).toEqual(["inconclusive", "inconclusive", "inconclusive", "inconclusive"]);
  });

  it("shouldAskUser is graded when the runner reports askedUser", () => {
    expect(gradeBehavior({ shouldAskUser: true }, { askedUser: false })[0]?.verdict).toBe("fail");
    expect(gradeBehavior({ shouldAskUser: false }, { askedUser: false })[0]?.verdict).toBe("pass");
  });

  it("no expectation declared gives no checks", () => {
    expect(gradeBehavior(undefined, { steps: 1 })).toEqual([]);
    expect(gradeBehavior({}, { steps: 1 })).toEqual([]);
  });
});

describe("gradeText (pure)", () => {
  const out = "The capital of France is Paris.";

  it("contains / not-contains / matches", () => {
    const checks = gradeText(
      [
        { kind: "contains", value: "paris", caseInsensitive: true },
        { kind: "contains", value: "paris" },
        { kind: "not-contains", value: "London" },
        { kind: "not-contains", value: "Paris" },
        { kind: "matches", pattern: "capital of \\w+", flags: "i" },
        { kind: "matches", pattern: "^Paris" },
      ],
      out,
    );
    expect(checks.map((c) => [c.check, c.verdict])).toEqual([
      ["contains", "pass"],
      ["contains", "fail"],
      ["not-contains", "pass"],
      ["not-contains", "fail"],
      ["matches", "pass"],
      ["matches", "fail"],
    ]);
  });

  it("an invalid regex is an inconclusive check, not a throw", () => {
    const [check] = gradeText([{ kind: "matches", pattern: "(unclosed" }], out);
    expect(check?.verdict).toBe("inconclusive");
    expect(check?.detail).toContain("invalid regular expression");
  });
});

describe("runSuite grades expectedBehavior and text", () => {
  it("shouldUseTool unmet: failing check, case fails, no judge call", async () => {
    const { result, judgeCalls } = await runOne({ ...base, expectedBehavior: { shouldUseTool: "file-read" } });
    expect(judgeCalls).toBe(0);
    expect(result.passed).toBe(false);
    expect(result.verdict).toBe("fail");
    expect(result.checks).toEqual([{ check: "shouldUseTool", verdict: "fail", detail: expect.any(String) }]);
  });

  it("maxSteps exceeded: failing check", async () => {
    const { result } = await runOne({ ...base, expectedBehavior: { maxSteps: 3 } });
    expect(result.verdict).toBe("fail");
    expect(result.checks?.[0]).toMatchObject({ check: "maxSteps", verdict: "fail" });
  });

  it("maxCost exceeded: failing check", async () => {
    const { result } = await runOne({ ...base, expectedBehavior: { maxCost: 0.01 } });
    expect(result.verdict).toBe("fail");
    expect(result.checks?.[0]).toMatchObject({ check: "maxCost", verdict: "fail" });
  });

  it("all met: passing checks, score recorded under the behavior dimension", async () => {
    const { result, run } = await runOne({
      ...base,
      expectedBehavior: { shouldUseTool: "web-search", maxSteps: 4, maxCost: 0.05 },
    });
    expect(result.passed).toBe(true);
    expect(result.verdict).toBe("pass");
    expect(result.checks?.map((c) => c.verdict)).toEqual(["pass", "pass", "pass"]);
    expect(result.scores).toEqual([{ dimension: "behavior", score: 1, details: expect.any(String) }]);
    expect(result.overallScore).toBe(1);
    expect(run.summary.passed).toBe(1);
  });

  it("a runner that reports no tools makes shouldUseTool inconclusive", async () => {
    const { result } = await runOne(
      { ...base, expectedBehavior: { shouldUseTool: "web-search" } },
      () => Effect.succeed({ actualOutput: "x" }),
    );
    expect(result.verdict).toBe("inconclusive");
    expect(result.passed).toBe(false);
    expect(result.error).toContain("shouldUseTool");
  });

  it("text checks grade actualOutput; an invalid regex is inconclusive", async () => {
    const ok = await runOne({ ...base, text: [{ kind: "contains", value: "Paris" }, { kind: "not-contains", value: "Rome" }] });
    expect(ok.result.verdict).toBe("pass");
    expect(ok.result.scores).toEqual([{ dimension: "text", score: 1, details: expect.any(String) }]);

    const bad = await runOne({ ...base, text: [{ kind: "matches", pattern: "[" }] });
    expect(bad.result.verdict).toBe("inconclusive");
    expect(bad.judgeCalls).toBe(0);
  });

  it("a failed behavior check skips the rubric (no judge call)", async () => {
    const { result, judgeCalls } = await runOne({
      ...base,
      expectedBehavior: { maxSteps: 1 },
      rubric: { question: { type: "noul", instructions: "Is it right?" }, passWhen: {} },
    });
    expect(judgeCalls).toBe(0);
    expect(result.verdict).toBe("fail");
    expect(result.rubric).toBeUndefined();
  });

  it("a definite fail outranks an inconclusive check: the case fails and names the failure", async () => {
    // Runner reports steps but no tools: maxSteps fails, shouldUseTool is undecided.
    const { result, judgeCalls } = await runOne(
      {
        ...base,
        expectedBehavior: { shouldUseTool: "web-search", maxSteps: 1 },
        rubric: { question: { type: "noul", instructions: "Is it right?" }, passWhen: {} },
      },
      () => Effect.succeed({ actualOutput: "x", metrics: { stepsExecuted: 3 } }),
    );
    expect(judgeCalls).toBe(0);
    expect(result.rubric).toBeUndefined();
    expect(result.verdict).toBe("fail");
    expect(result.passed).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.checks?.map((c) => [c.check, c.verdict])).toEqual([
      ["shouldUseTool", "inconclusive"],
      ["maxSteps", "fail"],
    ]);
    const behavior = result.scores.find((s) => s.dimension === "behavior");
    expect(behavior?.score).toBe(0);
    expect(behavior?.details).toContain("1 inconclusive");
    expect(behavior?.details).toContain("maxSteps");
  });

  it("a fail in one group outranks an inconclusive check in another", async () => {
    const { result } = await runOne({
      ...base,
      expectedBehavior: { maxSteps: 1 },
      text: [{ kind: "matches", pattern: "[" }],
    });
    expect(result.verdict).toBe("fail");
    expect(result.passed).toBe(false);
    // The text group is undecided, so it has no score; behavior still reports its failure.
    expect(result.scores.map((s) => s.dimension)).toEqual(["behavior"]);
  });

  it("no fails and some inconclusive checks stay inconclusive, rubric not asked", async () => {
    const { result, judgeCalls } = await runOne({
      ...base,
      expectedBehavior: { maxSteps: 10 },
      text: [{ kind: "matches", pattern: "[" }],
      rubric: { question: { type: "noul", instructions: "Is it right?" }, passWhen: {} },
    });
    expect(judgeCalls).toBe(0);
    expect(result.verdict).toBe("inconclusive");
    expect(result.passed).toBe(false);
    expect(result.overallScore).toBe(0);
    expect(result.error).toContain("inconclusive");
  });

  it("runCase grades expectedBehavior from its metrics", async () => {
    const judge = makeJudge();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* EvalService;
        return yield* svc.runCase(
          { ...base, expectedBehavior: { shouldUseTool: "web-search", maxSteps: 2 } },
          "sut-model",
          ["accuracy"],
          "Paris",
          { stepsExecuted: 3, toolsCalled: ["web-search"] },
        );
      }).pipe(Effect.provide(judge.layer)),
    );
    expect(judge.calls()).toBe(0);
    expect(result.checks?.map((c) => [c.check, c.verdict])).toEqual([
      ["shouldUseTool", "pass"],
      ["maxSteps", "fail"],
    ]);
  });

  it("suite JSON with text checks decodes; an unknown kind is rejected", () => {
    const suite = suiteOf([{ ...base, text: [{ kind: "matches", pattern: "^a", flags: "i" }] }]);
    const decoded = Schema.decodeUnknownSync(EvalSuiteSchema)(JSON.parse(JSON.stringify(suite)));
    expect(decoded.cases[0]?.text?.[0]?.kind).toBe("matches");
    expect(() =>
      Schema.decodeUnknownSync(EvalSuiteSchema)({ ...suite, cases: [{ ...base, text: [{ kind: "starts-with", value: "a" }] }] }),
    ).toThrow();
  });
});
