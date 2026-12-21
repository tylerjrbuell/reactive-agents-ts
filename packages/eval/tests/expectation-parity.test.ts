import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  EXPECTATION_KINDS,
  EvalService,
  compileExpectationsToEvalCase,
  evaluateGate,
  evaluateLiftGate,
  gradeBehavior,
  gradeCase,
  gradeExpectation,
  gradeExpectations,
  gradeExpectationsWithJudge,
  gradeJsonSchema,
  gradeStructured,
  gradeText,
  parseExpectations,
  projectLedgerDimensions,
  summarizeRepeats,
  type Expectation,
  type ExpectationRunFacts,
} from "../src/index.js";

const baseFacts: ExpectationRunFacts = {
  output: "Hello world 42",
  toolsCalled: ["search", "read", "search"],
  iterations: 3,
  costUsd: 0.012,
  costComplete: true,
};

describe("EXPECTATION_KINDS", () => {
  it("covers all 9 Cortex expectation kinds plus structured-output", () => {
    expect(EXPECTATION_KINDS).toEqual([
      "includes",
      "excludes",
      "output-equals",
      "regex",
      "tool-called",
      "tool-not-called",
      "max-iterations",
      "max-cost-usd",
      "rubric",
      "structured-output",
    ]);
  });
});

describe("gradeExpectation — deterministic parity", () => {
  it("grades output-equals with trimming and optional caseInsensitive", () => {
    expect(gradeExpectation({ kind: "output-equals", value: "  Hello world 42  " }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "output-equals", value: "hello world 42" }, baseFacts).verdict).toBe("fail");
    expect(
      gradeExpectation({ kind: "output-equals", value: "hello world 42", caseInsensitive: true }, baseFacts).verdict,
    ).toBe("pass");
  });

  it("grades includes and excludes with optional caseInsensitive", () => {
    expect(gradeExpectation({ kind: "includes", value: "world" }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "includes", value: "WORLD" }, baseFacts).verdict).toBe("fail");
    expect(gradeExpectation({ kind: "includes", value: "WORLD", caseInsensitive: true }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "excludes", value: "error" }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "excludes", value: "hello", caseInsensitive: true }, baseFacts).verdict).toBe("fail");
  });

  it("grades regex with flags and returns inconclusive on invalid regex", () => {
    expect(gradeExpectation({ kind: "regex", pattern: "\\d{2}$" }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "regex", pattern: "hello", flags: "i" }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "regex", pattern: "^nope" }, baseFacts).verdict).toBe("fail");
    expect(gradeExpectation({ kind: "regex", pattern: "[unclosed" }, baseFacts).verdict).toBe("inconclusive");
  });

  it("grades tool-called and tool-not-called", () => {
    expect(gradeExpectation({ kind: "tool-called", tool: "search" }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "tool-called", tool: "write" }, baseFacts).verdict).toBe("fail");
    expect(gradeExpectation({ kind: "tool-not-called", tool: "write" }, baseFacts).verdict).toBe("pass");
    const bad = gradeExpectation({ kind: "tool-not-called", tool: "search" }, baseFacts);
    expect(bad.verdict).toBe("fail");
    expect(bad.detail).toContain("2 times");
  });

  it("grades max-iterations inclusively", () => {
    expect(gradeExpectation({ kind: "max-iterations", value: 3 }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "max-iterations", value: 2 }, baseFacts).verdict).toBe("fail");
  });

  it("grades max-cost-usd honestly when costComplete is false", () => {
    expect(gradeExpectation({ kind: "max-cost-usd", value: 0.012 }, baseFacts).verdict).toBe("pass");
    expect(gradeExpectation({ kind: "max-cost-usd", value: 0.01 }, baseFacts).verdict).toBe("fail");

    const incompleteUnder = { ...baseFacts, costUsd: 0.005, costComplete: false };
    expect(gradeExpectation({ kind: "max-cost-usd", value: 0.02 }, incompleteUnder).verdict).toBe("inconclusive");

    const incompleteOver = { ...baseFacts, costUsd: 0.05, costComplete: false };
    expect(gradeExpectation({ kind: "max-cost-usd", value: 0.02 }, incompleteOver).verdict).toBe("fail");
  });

  it("returns inconclusive for rubric without a judge", () => {
    const res = gradeExpectation({ kind: "rubric", criterion: "Is the answer polite?" }, baseFacts);
    expect(res.verdict).toBe("inconclusive");
  });
});

describe("gradeJsonSchema & structured-output", () => {
  const userSchema = {
    type: "object",
    required: ["id", "name", "active"],
    properties: {
      id: { type: "integer", minimum: 1 },
      name: { type: "string", minLength: 2, maxLength: 50 },
      active: { type: "boolean" },
      role: { enum: ["admin", "member"] },
      score: { type: "number", minimum: 0, maximum: 100 },
      tags: { type: "array", minItems: 1, items: { type: "string" } },
      email: { type: "string", pattern: "^[^@]+@[^@]+$" },
    },
    additionalProperties: false,
  } as const;

  it("passes a valid object against JSON Schema (0 LLM tokens)", () => {
    const grade = gradeJsonSchema(userSchema, {
      id: 7,
      name: "Ada",
      active: true,
      role: "admin",
      score: 99.5,
      tags: ["math"],
      email: "ada@example.com",
    });
    expect(grade.verdict).toBe("pass");
    expect(grade.failed).toBe(0);
    expect(grade.invalid).toBe(0);
  });

  it("fails on missing required key, wrong primitive type, and additionalProperties", () => {
    const grade = gradeJsonSchema(userSchema, {
      id: 3.14,
      name: "A",
      extra: true,
    });
    expect(grade.verdict).toBe("fail");
    const paths = grade.fields.filter((f) => f.outcome === "fail").map((f) => f.path);
    expect(paths).toContain("/active");
    expect(paths).toContain("/id");
    expect(paths).toContain("/name");
    expect(paths).toContain("/extra");
  });

  it("marks invalid regex pattern in schema as inconclusive", () => {
    const grade = gradeJsonSchema({ type: "string", pattern: "[bad" }, "hello");
    expect(grade.verdict).toBe("inconclusive");
    expect(grade.invalid).toBe(1);
  });

  it("grades structured-output expectation from raw JSON string output", () => {
    const okFacts: ExpectationRunFacts = {
      ...baseFacts,
      output: JSON.stringify({ id: 1, name: "Grace", active: true }),
    };
    const pass = gradeExpectation({ kind: "structured-output", jsonSchema: userSchema }, okFacts);
    expect(pass.verdict).toBe("pass");

    const badJson = gradeExpectation(
      { kind: "structured-output", jsonSchema: userSchema },
      { ...baseFacts, output: "not json" },
    );
    expect(badJson.verdict).toBe("fail");
    expect(badJson.detail).toContain("JSON");
  });

  it("integrates jsonSchema into gradeStructured and gradeCase", async () => {
    const s = gradeStructured({ id: 2, name: "Lin", active: false }, { jsonSchema: userSchema });
    expect(s.verdict).toBe("pass");

    const cg = await Effect.runPromise(
      gradeCase(
        {
          id: "c1",
          name: "schema case",
          input: "emit user",
          structured: { jsonSchema: userSchema },
        },
        JSON.stringify({ id: 2, name: "Lin", active: false }),
        undefined,
        undefined,
      ),
    );
    expect(cg.verdict).toBe("pass");
    expect(cg.passed).toBe(true);
  });
});

describe("gradeExpectations & gradeExpectationsWithJudge", () => {
  it("skips rubric when a deterministic check fails and reports fail overall", async () => {
    let judgeCalled = false;
    const expectations: readonly Expectation[] = [
      { kind: "includes", value: "missing-token" },
      { kind: "rubric", criterion: "Is it accurate?" },
    ];
    const result = await Effect.runPromise(
      gradeExpectationsWithJudge(expectations, baseFacts, "task", async () => {
        judgeCalled = true;
        return { verdict: "pass", reason: "ok", costUsd: 0.01 };
      }),
    );
    expect(judgeCalled).toBe(false);
    expect(result.verdict).toBe("fail");
    expect(result.checks[1]?.verdict).toBe("skipped");
    expect(result.judgeCostUsd).toBe(0);
  });

  it("runs rubric when all deterministic checks pass and accumulates judge cost", async () => {
    const expectations: readonly Expectation[] = [
      { kind: "includes", value: "Hello" },
      { kind: "tool-not-called", tool: "delete" },
      { kind: "rubric", criterion: "Clear answer?" },
    ];
    const result = await Effect.runPromise(
      gradeExpectationsWithJudge(expectations, baseFacts, "task", async () => ({
        verdict: "pass",
        reason: "concise and clear",
        costUsd: 0.0025,
      })),
    );
    expect(result.verdict).toBe("pass");
    expect(result.judgeCostUsd).toBeCloseTo(0.0025, 6);
  });

  it("turns thrown judge errors into inconclusive", async () => {
    const result = await Effect.runPromise(
      gradeExpectationsWithJudge([{ kind: "rubric", criterion: "Helpful?" }], baseFacts, "task", async () => {
        throw new Error("timeout");
      }),
    );
    expect(result.verdict).toBe("inconclusive");
    expect(result.checks[0]?.detail).toContain("timeout");
  });

  it("gradeExpectations returns deterministic results without running a judge", () => {
    const res = gradeExpectations(
      [
        { kind: "output-equals", value: "Hello world 42" },
        { kind: "max-iterations", value: 5 },
      ],
      baseFacts,
    );
    expect(res.every((r) => r.verdict === "pass")).toBe(true);
  });
});

describe("parseExpectations", () => {
  it("parses all valid expectation kinds including structured-output", () => {
    const raw = [
      { kind: "output-equals", value: "ok", caseInsensitive: true },
      { kind: "includes", value: "o" },
      { kind: "excludes", value: "bad" },
      { kind: "regex", pattern: "^ok$", flags: "i" },
      { kind: "tool-called", tool: "search" },
      { kind: "tool-not-called", tool: "rm" },
      { kind: "max-iterations", value: 5 },
      { kind: "max-cost-usd", value: 1.5 },
      { kind: "rubric", criterion: "Is it valid?" },
      { kind: "structured-output", jsonSchema: { type: "object", required: ["id"] } },
    ];
    const parsed = parseExpectations(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.expectations).toHaveLength(10);
  });

  it("rejects unknown kinds, unsafe regex flags, and empty lists", () => {
    expect(parseExpectations([]).ok).toBe(false);
    expect(parseExpectations([{ kind: "nope" }]).ok).toBe(false);
    expect(parseExpectations([{ kind: "regex", pattern: "a", flags: "g" }]).ok).toBe(false);
  });
});

describe("gradeText equals & gradeBehavior shouldNotUseTool / costComplete", () => {
  it("supports equals text check with trim + caseInsensitive", () => {
    expect(gradeText([{ kind: "equals", value: "  hi  " }], "hi\n")[0]?.verdict).toBe("pass");
    expect(gradeText([{ kind: "equals", value: "HI", caseInsensitive: true }], "hi")[0]?.verdict).toBe("pass");
    expect(gradeText([{ kind: "equals", value: "HI" }], "hi")[0]?.verdict).toBe("fail");
  });

  it("supports shouldNotUseTool and costComplete on gradeBehavior", () => {
    expect(gradeBehavior({ shouldNotUseTool: "rm" }, { toolsCalled: ["read"] })[0]?.verdict).toBe("pass");
    expect(gradeBehavior({ shouldNotUseTool: "rm" }, { toolsCalled: ["rm"] })[0]?.verdict).toBe("fail");
    expect(gradeBehavior({ maxCost: 1 }, { costUsd: 0.2, costComplete: false })[0]?.verdict).toBe("inconclusive");
    expect(gradeBehavior({ maxCost: 1 }, { costUsd: 2, costComplete: false })[0]?.verdict).toBe("fail");
  });
});

describe("compileExpectationsToEvalCase", () => {
  it("compiles single-instance expectations losslessly into an EvalCase", () => {
    const compiled = compileExpectationsToEvalCase({
      id: "case-1",
      name: "Full case",
      input: "Do the thing",
      expectations: [
        { kind: "output-equals", value: '{"ok":true}' },
        { kind: "includes", value: "ok" },
        { kind: "excludes", value: "error" },
        { kind: "regex", pattern: "true" },
        { kind: "tool-called", tool: "search" },
        { kind: "tool-not-called", tool: "delete" },
        { kind: "max-iterations", value: 4 },
        { kind: "max-cost-usd", value: 0.5 },
        { kind: "rubric", criterion: "Accurate?" },
        { kind: "structured-output", jsonSchema: { type: "object", required: ["ok"] } },
      ],
    });
    expect(compiled.notes).toHaveLength(0);
    expect(compiled.evalCase.expectedOutput).toBe('{"ok":true}');
    expect(compiled.evalCase.expectedBehavior).toEqual({
      shouldUseTool: "search",
      shouldNotUseTool: "delete",
      maxSteps: 4,
      maxCost: 0.5,
    });
    expect(compiled.evalCase.text).toHaveLength(4);
    expect(compiled.evalCase.structured?.jsonSchema).toEqual({ type: "object", required: ["ok"] });
    expect(compiled.evalCase.rubric?.question.type).toBe("noul");
  });
});

describe("index exports parity for Wave 1.6b", () => {
  it("exports evaluateGate (aliasing evaluateLiftGate), projectLedgerDimensions, EvalService, and summarizeRepeats", () => {
    expect(evaluateGate).toBe(evaluateLiftGate);
    expect(typeof projectLedgerDimensions).toBe("function");
    expect(typeof summarizeRepeats).toBe("function");
    expect(EvalService).toBeDefined();
  });
});
