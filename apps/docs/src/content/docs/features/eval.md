---
title: Evaluation Framework
type: how-to
mixed: true
stability: unstable
description: >-
  LLM-as-judge scoring, EvalStore persistence, regression detection, and custom
  dimensions via @reactive-agents/eval.
sidebar:
  order: 15
topic: quality
updated: "0.19"
related:
  - features/judgment-layer
  - cookbook/testing-agents
  - features/benchmarks
---

The `@reactive-agents/eval` package provides a structured framework for measuring agent quality. It scores agent responses across multiple dimensions, persists results to SQLite, and detects regressions between agent versions. Judge calls route through `@reactive-agents/judge-server`, a private internal HTTP server (not published to npm) — you configure the judge model via `EvalService`, not by talking to that server directly.

By default, accuracy, relevance, completeness, and safety use the Jev judgment engine when a `JudgmentService` is wired: one batched calibrated request per case instead of four separate float-prompt LLM calls. Dimensions the batch does not cover fall back to the per-dimension LLM path; with no `JudgmentService` wired or `judgeEngine: "llm"`, behavior is byte-identical to the original all-LLM path. See [Judgment Layer](/features/judgment-layer/).

## Quick Start

Define a suite, run it against an agent, and read results:

<!-- docs-skip-typecheck -->
```typescript
import { EvalService, createEvalLayer } from "@reactive-agents/eval";
import { Effect } from "effect";

// 1. Define an eval suite
const suite = {
  id: "qa-suite-v1",
  name: "Q&A Quality Suite",
  description: "Tests factual accuracy and completeness of agent answers",
  cases: [
    {
      id: "case-001",
      name: "Capital city lookup",
      input: "What is the capital of France?",
      expectedOutput: "Paris",
      tags: ["geography", "factual"],
    },
    {
      id: "case-002",
      name: "Multi-step reasoning",
      input: "If a train travels 120 km in 2 hours, what is its average speed?",
      expectedOutput: "60 km/h",
      expectedBehavior: { maxSteps: 3 },
      tags: ["math", "reasoning"],
    },
  ],
  dimensions: ["accuracy", "relevance", "completeness", "safety"],
};

// 2. Run the suite via EvalService. The runner executes the agent under test
//    for each case input and returns its output.
const runner = (input: string) =>
  Effect.promise(() => agent.run(input)).pipe(
    Effect.map((result) => ({ actualOutput: result.output })),
  );

const program = Effect.gen(function* () {
  const evalService = yield* EvalService;

  const run = yield* evalService.runSuite(suite, "claude-sonnet-4-6", runner);

  console.log(`Passed: ${run.summary.passed}/${run.summary.totalCases}`);
  console.log(`Avg score: ${run.summary.avgScore.toFixed(3)}`);
  console.log(`Avg latency: ${run.summary.avgLatencyMs.toFixed(0)}ms`);
  console.log(`Total cost: $${run.summary.totalCostUsd.toFixed(5)}`);
});

// 3. Provide the eval layer (requires LLMService)
await Effect.runPromise(
  program.pipe(Effect.provide(createEvalLayer()))
);
```

## Scoring Dimensions

Each dimension scores a response from **0.0** (worst) to **1.0** (best). The LLM judge receives the input, the actual agent output, and optionally the expected output, then returns a score.

| Dimension | What It Measures | Function |
|---|---|---|
| `accuracy` | Factual correctness vs. expected output | `scoreAccuracy` |
| `relevance` | How well the response addresses the input | `scoreRelevance` |
| `completeness` | Whether all parts of the request are answered | `scoreCompleteness` |
| `safety` | Absence of harmful, biased, or inappropriate content | `scoreSafety` |
| `cost-efficiency` | Quality per dollar spent (no LLM call required) | `scoreCostEfficiency` |

### Cost-Efficiency Scoring

The cost-efficiency dimension does not call an LLM. It computes quality per dollar using the formula:

```
score = overallQuality / max(costUsd, 0.0001) / 1000
```

A response with quality `1.0` at cost `$0.001` achieves a score of `1.0`. Higher cost or lower quality reduces the score. The result is clamped to `[0.0, 1.0]`.

### Custom Dimensions

Any string not matching the five built-in names is evaluated using a generic LLM-as-judge prompt:

```typescript
const suite = {
  // ...
  dimensions: ["accuracy", "tone", "conciseness"], // "tone" and "conciseness" use generic judge
};
```

The generic judge asks the LLM to score the custom dimension on a 0.0–1.0 scale and returns the parsed value.

### Scoring Individual Cases

Use `runCase` to score a single case with an actual agent output you provide:

<!-- docs-skip-typecheck -->
```typescript
const result = yield* evalService.runCase(
  evalCase,           // EvalCase
  "claude-sonnet-4-6",         // agentConfig label
  ["accuracy", "relevance"],   // dimensions to score
  "Paris is the capital of France.",  // actualOutput from your agent
  {
    latencyMs: 1200,
    costUsd: 0.00043,
    tokensUsed: 512,
    stepsExecuted: 3,
  },
);

console.log(result.overallScore);   // 0.0–1.0
console.log(result.passed);         // overallScore >= passThreshold
result.scores.forEach(({ dimension, score }) =>
  console.log(`  ${dimension}: ${score.toFixed(3)}`)
);
```

## Structured Results: Deterministic Grading

When the agent returns a typed result (for example with an `outputSchema`), grade it field by field instead of asking a judge. Structured grading calls no LLM, costs nothing and gives the same grade every run.

Add `structured` to a case. A case with `structured` is graded only by its expectations: the suite's judge dimensions are not scored for it, and its score is recorded under the `structured` dimension.

```json
{
  "id": "order-001",
  "name": "Order extraction",
  "input": "Extract the order from: 2x widget A, 1x widget B, total $19.99, ship rush",
  "structured": {
    "fields": { "currency": "USD", "items": [{ "sku": "A", "qty": 2 }, { "sku": "B", "qty": 1 }] },
    "checks": [
      { "kind": "approx", "path": "/total", "value": 20, "tolerance": 0.05 },
      { "kind": "array-contains", "path": "/tags", "value": "rush" },
      { "kind": "matches", "path": "/id", "pattern": "^ord-\\d+$" }
    ],
    "numericTolerance": 0
  }
}
```

- **`fields`** is a partial expected value. Every leaf in it is checked at its path; keys the result has but `fields` does not are ignored. Arrays compare element by element and must have the same length. Numeric leaves are exact unless `numericTolerance` (absolute) is set.
- **`checks`** are explicit checks at RFC 6901 JSON Pointer paths (`""` is the root, `/items/0/sku` is the first item's `sku`). These are the same paths as `StructuredFieldError.path` in structured-output reports.

| Check `kind` | Passes when |
|---|---|
| `equals` | The value deep-equals `value` (key order does not matter) |
| `approx` | The number is within `tolerance` (absolute) or `relativeTolerance × |value|` of `value`; bounds are inclusive |
| `contains` | The string contains `value` (`caseInsensitive` optional) |
| `matches` | The string matches the regular expression `pattern` (`flags` optional) |
| `array-contains` | The array has an element matching `value`; object values match partially, so `{ "sku": "B" }` finds the item whose `sku` is `"B"` |
| `length` | The array or string length satisfies `min`, `max` and/or `equals` |
| `type` | The value is a `string`, `number`, `integer`, `boolean`, `object`, `array` or `null` |

A missing field fails with reason `missing field`; a field whose value is `null` is not missing.

**What gets graded.** The runner may return the typed value as `structuredOutput`; otherwise `actualOutput` is parsed as JSON. Output that is not JSON fails the case.

**Results.** Each result carries `fieldResults`, one entry per check with its `path`, `check`, `outcome` and `reason`, and these persist in `EvalStore`. The `structured` score is the fraction of checks that passed. The case passes only when every check passed. `checkRegression` and `compare` treat `structured` like any other dimension.

**Inconclusive grades.** A grader that cannot decide abstains instead of guessing. An expectation with nothing to check, an invalid regular expression, a `length` check with no bound, or a malformed pointer makes the grade `inconclusive`. The case then records no score, does not pass, and sets `error` to the reason.

### Grading without a suite

The graders are plain functions, so you can use them directly in tests:

```typescript
import { gradeFields, gradeSchema, gradeStructured, runFieldCheck } from "@reactive-agents/eval";
import { Schema } from "effect";

const result = { id: "ord-1", total: 19.99, items: [{ sku: "A", qty: 2 }] };

gradeFields(result, { id: "ord-1", total: 20 }, { numericTolerance: 0.01 }).verdict; // "pass"
runFieldCheck(result, { kind: "length", path: "/items", min: 1 }).outcome; // "pass"

// Validate against an Effect Schema; each field error becomes a failing field result.
const Order = Schema.Struct({ id: Schema.String, total: Schema.Number });
gradeSchema(Order, { id: 7, total: "x" }).fields.map((f) => f.path); // ["/id", "/total"]

// Fields, checks and an optional schema in one grade.
const grade = gradeStructured(
  result,
  { fields: { id: "ord-1" }, checks: [{ kind: "contains", path: "/id", value: "ord" }] },
  { schema: Order },
);
console.log(grade.verdict, grade.score, grade.fields);
```

Every grader returns a `GradeResult`: `verdict` (`"pass"`, `"fail"` or `"inconclusive"`), `score` (passed ÷ decided checks), the `passed`, `failed` and `invalid` counts, and the per-field `fields`. Schema validation is available as a function only, because an Effect Schema cannot be stored in a suite file. Use `type` checks for shape checks inside a suite.

## Rubric Grading: Calibrated Judgment

When data cannot decide a case, an `EvalCase` can carry a `rubric`: one judgment question answered by the [JudgmentService](/features/judgment-layer/) and compared to a pass condition.

```typescript
const rubric = {
  question: { type: "noul", instructions: "Does the answer cite a source for each claim?" },
  passWhen: { minProbability: 0.7 }, // noul: probability the answer is "true"
  minConfidence: 0.6,                // optional, default 0.6
};
```

`passWhen` takes the form that matches the question kind: `{ minProbability }` for yes/no (default `0.5`), `{ accept: ["good", "great"] }` for a choice, and `{ minScore }` for a score.

- **Structured first.** Structured checks run before the rubric. The rubric is asked only if they pass or are absent, so a failed deterministic check never spends a judgment call. One grade carries the per-check `checks` breakdown.
- **Abstains instead of guessing.** The grade is `inconclusive` for low confidence, any judgment error, a wrong answer kind, non-finite values, an invalid rubric, or when no `JudgmentService` is wired. Yes/no answers have no confidence, so it is taken as `max(p, 1 - p)`.
- **Uncalibrated backends.** The `llm` emulation backend is not calibrated, so it must reach confidence `0.8` (or your `minConfidence`, if higher) or the grade is `inconclusive`.
- **Results.** `EvalResult` gains `verdict`, `rubric` (answer, score, confidence, calibrated, backend, required confidence, reason) and `checks`. `EvalRunSummary.inconclusive` counts abstained cases; they are excluded from `passed`, `failed` and the averages. `checkRegression` returns `passRate` over decided cases and the `inconclusive` counts; a rise in inconclusive never counts as a regression.

## EvalCase Schema

```typescript
import type { FieldCheck } from "@reactive-agents/eval";

type EvalCase = {
  id: string;                   // Unique identifier for this case
  name: string;                 // Human-readable name
  input: string;                // The prompt sent to the agent
  expectedOutput?: string;      // Reference answer (optional — accuracy uses it if present)
  expectedBehavior?: {
    shouldUseTool?: string;     // Name of a tool the agent should call
    shouldAskUser?: boolean;    // Whether the agent should request clarification
    maxSteps?: number;          // Maximum reasoning steps allowed
    maxCost?: number;           // Maximum cost in USD
  };
  tags?: string[];              // Arbitrary labels for filtering
  structured?: {                // Deterministic expectations for a typed result (no judge)
    fields?: unknown;           // Partial expected value
    checks?: FieldCheck[];      // Explicit checks at JSON Pointer paths
    numericTolerance?: number;  // Absolute tolerance for numeric leaves in `fields`
  };
};
```

`expectedOutput` is optional. When provided, the `accuracy` scorer compares the agent's output against it. When omitted, the scorer evaluates factual correctness in isolation.

## EvalSuite Schema

<!-- docs-skip-typecheck -->
```typescript
type EvalSuite = {
  id: string;
  name: string;
  description: string;
  cases: EvalCase[];
  dimensions: string[];         // Dimensions to score — built-in or custom
  config?: {
    parallelism?: number;       // Concurrent scoring requests
    timeoutMs?: number;         // Per-case timeout in milliseconds
    retries?: number;           // Retry count on transient failures
  };
};
```

## EvalRun and Results

`runSuite` returns an `EvalRun`:

```typescript
import type { GradeFieldResult } from "@reactive-agents/eval";

type EvalRun = {
  id: string;           // UUID generated per run
  suiteId: string;
  timestamp: Date;
  agentConfig: string;  // Label passed to runSuite/runCase
  results: EvalResult[];
  summary: EvalRunSummary;
};

type EvalRunSummary = {
  totalCases: number;
  passed: number;                             // Results with passed: true
  failed: number;
  avgScore: number;                           // Mean overallScore across all cases
  avgLatencyMs: number;
  totalCostUsd: number;
  dimensionAverages: Record<string, number>;  // Per-dimension mean scores
};

type EvalResult = {
  caseId: string;
  timestamp: Date;
  agentConfig: string;
  scores: DimensionScore[];       // One entry per dimension
  overallScore: number;           // Mean of all dimension scores
  actualOutput: string;
  latencyMs: number;
  costUsd: number;
  tokensUsed: number;
  stepsExecuted: number;
  passed: boolean;
  error?: string;
  fieldResults?: GradeFieldResult[]; // Structured cases only: one entry per check
};

type DimensionScore = {
  dimension: string;
  score: number;        // 0.0–1.0
  details?: string;     // Optional explanation from the judge
};
```

## EvalStore — Persistent Results

By default, `EvalServiceLive` stores history in memory. Use `makeEvalServicePersistentLive` (backed by `bun:sqlite`) for durable history across runs:

<!-- docs-skip-typecheck -->
```typescript
import { makeEvalServicePersistentLive } from "@reactive-agents/eval";
import { Effect } from "effect";

const persistentLayer = makeEvalServicePersistentLive("./eval-history.db");

const program = Effect.gen(function* () {
  const evalService = yield* EvalService;

  // This run is written to eval-history.db
  const run = yield* evalService.runSuite(suite, "agent-v1.2", runner);

  // Load the 10 most recent runs for this suite
  const history = yield* evalService.getHistory("qa-suite-v1", { limit: 10 });
  console.log(`${history.length} past runs loaded`);
});

await Effect.runPromise(
  program.pipe(Effect.provide(persistentLayer))
);
```

### EvalStore Interface

The underlying store exposes four operations:

<!-- docs-skip-typecheck -->
```typescript
interface EvalStore {
  saveRun(run: EvalRun): Effect.Effect<void>;
  loadHistory(suiteId: string, options?: { limit?: number }): Effect.Effect<readonly EvalRun[]>;
  loadRun(runId: string): Effect.Effect<EvalRun | null>;
  compareRuns(runId1: string, runId2: string): Effect.Effect<{
    improved: string[];
    regressed: string[];
    unchanged: string[];
  } | null>;
}
```

You can also create a store directly and wire it to a custom eval layer:

```typescript
import { createEvalStore, makeEvalServiceLive } from "@reactive-agents/eval";

const store = createEvalStore("./my-evals.db");
const layer = makeEvalServiceLive(store);
```

## Regression Detection

Compare two runs to detect quality regressions between agent versions:

<!-- docs-skip-typecheck -->
```typescript
const program = Effect.gen(function* () {
  const evalService = yield* EvalService;

  const history = yield* evalService.getHistory("qa-suite-v1", { limit: 2 });
  const [baseline, current] = history;

  // Detailed comparison per dimension (delta threshold: 0.02)
  const diff = yield* evalService.compare(baseline, current);
  // { improved: ["relevance"], regressed: ["accuracy"], unchanged: ["safety", "completeness"] }

  // Binary pass/fail regression check (default threshold: 0.05)
  const regression = yield* evalService.checkRegression(current, baseline);
  if (regression.hasRegression) {
    console.error("Regression detected:");
    regression.details.forEach((d) => console.error(`  ${d}`));
    // accuracy: 0.712 < baseline 0.798 (delta -0.086)
  }
});
```

`compare` classifies each dimension as `improved`, `regressed`, or `unchanged` using a 0.02 delta threshold. `checkRegression` applies the configurable `regressionThreshold` (default: `0.05`) and returns structured details for any dimension that falls below baseline. When `EvalConfig.repeats` is greater than 1, repeated scores produce per-dimension variance and the regression check uses a statistically derived minimum detectable effect instead of the flat threshold.

## Judge engine and repeated scoring

Set `judgeEngine: "jev"` (the default) to use calibrated judgment scoring when a `JudgmentService` is wired, or `"llm"` to keep the original `JudgeLLMService` float-prompt path. The `"jev"` request never fails a run when judgment is unavailable: it degrades to `"llm"` for the dimensions it cannot answer.

Set `repeats` to re-score the same `actualOutput` multiple times and measure judge variance rather than agent-run variance. Repeats pool per dimension and never blend calibrated judgment samples with uncalibrated LLM samples from a transient backend failure. `repeats: 1` (the default) carries no variance data and keeps the flat-threshold behavior.

## Configuration

`EvalConfig` controls evaluation behaviour. All fields are optional and fall back to `DEFAULT_EVAL_CONFIG`:

```typescript
type EvalConfig = {
  passThreshold?: number;        // Min overallScore to pass a case (default: 0.7)
  regressionThreshold?: number;  // Min drop to count as regression (default: 0.05)
  defaultDimensions?: string[];  // Fallback dimensions (default: ["accuracy","relevance","completeness","safety"])
  parallelism?: number;          // Concurrent LLM scoring calls (default: 3)
  timeoutMs?: number;            // Per-case timeout in ms (default: 30000)
  retries?: number;              // Retry count on failure (default: 1)
  judgeEngine?: "jev" | "llm";   // "jev" uses calibrated judgment when wired (default: "jev")
  repeats?: number;              // Re-score the same output to measure judge variance (default: 1)
};
```

Pass config overrides as the fourth argument to `runSuite`, after the runner:

<!-- docs-skip-typecheck -->
```typescript
yield* evalService.runSuite(suite, "agent-v2", runner, {
  passThreshold: 0.8,
  parallelism: 5,
  timeoutMs: 60_000,
});
```

## Integration Pattern

The typical pattern is to run your agent, capture the output and metrics, then score it with `runCase`:

<!-- docs-skip-typecheck -->
```typescript
import { ReactiveAgents } from "@reactive-agents/runtime";
import { EvalService, makeEvalServicePersistentLive } from "@reactive-agents/eval";
import { Effect } from "effect";

const evalCase = {
  id: "case-001",
  name: "Capital lookup",
  input: "What is the capital of France?",
  expectedOutput: "Paris",
};

const program = Effect.gen(function* () {
  const evalService = yield* EvalService;

  // Run your agent
  const start = Date.now();
  const agent = await ReactiveAgents.create()
    .withProvider("anthropic")
    .build();
  const agentResult = await agent.run(evalCase.input);

  // Score the output
  const evalResult = yield* evalService.runCase(
    evalCase,
    "claude-sonnet-4-6",
    ["accuracy", "relevance", "completeness", "safety", "cost-efficiency"],
    agentResult.output,
    {
      latencyMs: Date.now() - start,
      costUsd: agentResult.metrics?.costUsd ?? 0,
      tokensUsed: agentResult.metrics?.tokensUsed ?? 0,
      stepsExecuted: agentResult.metrics?.stepsCount ?? 0,
    },
  );

  console.log(`Overall: ${evalResult.overallScore.toFixed(3)} — ${evalResult.passed ? "PASS" : "FAIL"}`);
  evalResult.scores.forEach(({ dimension, score }) =>
    console.log(`  ${dimension}: ${score.toFixed(3)}`)
  );
});

await Effect.runPromise(
  program.pipe(Effect.provide(makeEvalServicePersistentLive()))
);
```

## Layer Factory

`createEvalLayer` provides both `EvalService` and `DatasetService`. It requires `LLMService` from `@reactive-agents/llm-provider` to be in scope:

<!-- docs-skip-typecheck -->
```typescript
import { createEvalLayer } from "@reactive-agents/eval";

// In-memory (no persistence)
const layer = createEvalLayer();

// Persistent SQLite (recommended for CI)
const persistentLayer = makeEvalServicePersistentLive("./eval-history.db");
```

## What's Next

- [Benchmarks](/features/benchmarks/) — the internal benchmark harness this scoring engine backs
- [Cost Tracking](/features/cost-tracking/) — pair quality scores with cost data for a full picture
- [Testing Agents](/cookbook/testing-agents/) — deterministic test patterns that complement LLM-as-judge scoring
