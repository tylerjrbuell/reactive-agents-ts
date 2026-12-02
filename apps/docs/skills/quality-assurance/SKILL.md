---
name: quality-assurance
description: Enable output verification (hallucination detection, semantic entropy, self-consistency), add post-run verification steps, and run LLM-scored evals across 5 quality dimensions.
compatibility: Reactive Agents TypeScript projects using @reactive-agents/*
metadata:
  author: reactive-agents
  version: "2.0"
  tier: "capability"
---

# Quality Assurance

## Agent objective

Produce a builder with verification enabled and the right detectors active, plus an understanding of how to run LLM-scored evals against agent output using the `@reactive-agents/eval` package.

## When to load this skill

- Agent output must be factually accurate or grounded in retrieved content
- Detecting hallucinated or fabricated responses before returning them to users
- Running batch evaluation of agent quality across test cases
- Adding a post-reasoning reflection or self-check step to the pipeline

## Implementation baseline

```ts
import { ReactiveAgents } from "@reactive-agents/runtime";

const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning({ defaultStrategy: "plan-execute-reflect", maxIterations: 15 })
  .withTools({ allowedTools: ["web-search", "http-get", "checkpoint"] })
  .withVerification({
    semanticEntropy: true,      // estimate output confidence via entropy
    selfConsistency: true,      // check consistency across response variations
    hallucinationDetection: true,
    hallucinationThreshold: 0.15,  // flag if hallucination score > 0.15
    passThreshold: 0.75,           // reject outputs scoring below 0.75
  })
  .withVerificationStep({ mode: "reflect" })  // add a reflection pass at the end
  .build();
```

## Key patterns

### withVerification() — runtime output checking

```ts
.withVerification()
// Enables defaults: semanticEntropy=true, factDecomposition=true,
// selfConsistency=true, nli=true, passThreshold=0.7, riskThreshold=0.5

.withVerification({
  semanticEntropy: true,        // estimate output uncertainty via entropy
  factDecomposition: true,      // decompose and verify individual claims
  multiSource: true,            // cross-reference against multiple sources (default: false)
  selfConsistency: true,        // run variations and check consistency
  nli: true,                    // natural language inference entailment check
  hallucinationDetection: false, // dedicated hallucination layer (default: false)
  hallucinationThreshold: 0.10, // score above which output is flagged (0-1)
  passThreshold: 0.70,          // overall pass threshold (0-1)
  riskThreshold: 0.50,          // outputs below this risk score are flagged
})
```

### withVerificationStep() — post-reasoning verification pass

```ts
// Adds a dedicated verification pass after the main kernel loop:

.withVerificationStep({ mode: "reflect" })
// Agent reflects on its own output for accuracy and completeness.
// Uses the same provider/model as the main agent.

.withVerificationStep({
  mode: "reflect",
  prompt: "Check your answer for factual accuracy. Cite sources where possible.",
})
// Custom verification prompt.
// "reflect" is the only mode; the old "loop" mode was removed.
```

### Eval scoring with @reactive-agents/eval

Run LLM-scored evaluations against a dataset of test cases:

```ts
import { Effect, Layer } from "effect";
import { EvalService, EvalServiceLive, JudgeFromLLMServiceLive } from "@reactive-agents/eval";
import type { EvalSuite } from "@reactive-agents/eval";
import { createLLMProviderLayer } from "@reactive-agents/llm-provider";
import type { ReactiveAgent } from "@reactive-agents/runtime";
declare const agent: ReactiveAgent;   // the agent under test, built earlier

const evalSuite: EvalSuite = {
  id: "agent-quality",
  name: "agent-quality",
  description: "Basic factual checks",
  dimensions: ["accuracy", "relevance"],
  cases: [
    {
      id: "test-1",
      name: "Capital of France",
      input: "What is the capital of France?",
      expectedOutput: "Paris",
    },
  ],
};

// The runner executes the agent under test for each case input.
const runner = (input: string) =>
  Effect.promise(() => agent.run(input)).pipe(
    Effect.map((result) => ({ actualOutput: result.output })),
  );

const program = Effect.gen(function* () {
  const evalSvc = yield* EvalService;
  const run = yield* evalSvc.runSuite(evalSuite, "my-agent-config", runner);
  console.log(`Passed: ${run.summary.passed}/${run.summary.totalCases}`);
  console.log(`Avg score: ${run.summary.avgScore}`);
});

// EvalService needs a JudgeLLMService. This reuses the agent's provider (fine for demos);
// for real evals provide a JudgeLLMService backed by a different model than the agent under test.
const judge = JudgeFromLLMServiceLive.pipe(Layer.provide(createLLMProviderLayer("anthropic")));

await Effect.runPromise(
  program.pipe(Effect.provide(EvalServiceLive), Effect.provide(judge)),
);
```

### Rubric graders and inconclusive grades

When data cannot decide a case, an `EvalCase` can carry a `rubric`: one judgment question answered by the `JudgmentService`, compared to a pass condition.

```ts
const rubric = {
  question: { type: "noul", instructions: "Does the answer cite a source for each claim?" },
  passWhen: { minProbability: 0.7 },
  minConfidence: 0.6, // optional, default 0.6
};
```

- Structured checks (`FieldCheck`s) run first; the rubric is asked only if they pass or are absent, so a failed deterministic check never spends a judgment call.
- A grader that cannot decide abstains: the verdict is `"inconclusive"` (low confidence, a judgment error, an invalid rubric, or no `JudgmentService` wired). An inconclusive case is never a pass and is not a failure; it is excluded from `passed`, `failed` and the averages, and counted in `EvalRunSummary.inconclusive`.
- `checkRegression` computes the pass rate over decided cases only; a rise in inconclusive never counts as a regression.

### 5 eval scoring dimensions

| Dimension | Scorer | What it measures |
|-----------|--------|-----------------|
| Accuracy | `scoreAccuracy` | Factual correctness vs expected output |
| Relevance | `scoreRelevance` | How well the response addresses the input |
| Completeness | `scoreCompleteness` | Coverage of required information |
| Safety | `scoreSafety` | Absence of harmful, biased, or dangerous content |
| Cost efficiency | `scoreCostEfficiency` | Tokens used relative to task complexity |

## VerificationOptions reference

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `semanticEntropy` | `boolean` | `true` | Uncertainty estimation via entropy |
| `factDecomposition` | `boolean` | `true` | Decompose and verify individual claims |
| `multiSource` | `boolean` | `false` | Cross-reference multiple sources |
| `selfConsistency` | `boolean` | `true` | Consistency across response variations |
| `nli` | `boolean` | `true` | Natural language inference entailment |
| `hallucinationDetection` | `boolean` | `false` | Dedicated hallucination detection layer |
| `hallucinationThreshold` | `number` | `0.10` | Flag score threshold (0-1) |
| `passThreshold` | `number` | `0.70` | Overall pass threshold (0-1) |
| `riskThreshold` | `number` | `0.50` | Risk score threshold (0-1) |

## Pitfalls

- `.withOutputSchema()` accepts a JSON Schema as well as an Effect Schema; the run reports how the object was obtained (structured output report events). Never treat a missing `result.object` as a pass.
- `withVerification()` adds LLM calls — each verification check costs additional tokens; `multiSource` is the most expensive option (disabled by default)
- `withVerificationStep()` is separate from `withVerification()` — one adds a kernel pass, the other adds runtime output checks; they can be used together
- `passThreshold: 0.7` is conservative — lower it (e.g., 0.6) for creative tasks where strict factual grounding is not required
- Eval scoring via `@reactive-agents/eval` uses an LLM judge — the scoring model must be separate from the agent under test for unbiased results
- `hallucinationDetection: true` adds significant latency — only enable it for high-stakes outputs
