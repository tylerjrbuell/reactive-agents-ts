---
title: Verification
type: explanation
mixed: true
stability: unstable
description: >-
  Fact-checking and output quality verification using semantic entropy, fact
  decomposition, NLI, and hallucination detection.
sidebar:
  order: 5
topic: quality
related:
  - guides/guardrails
  - features/judgment-layer
  - reference/builder-api/safety-and-quality
---

The verification layer fact-checks agent outputs before they reach the user.

## One gate, two depths

[Verification](/concepts/how-it-fits/#verification) checks the final output
before the [exit gate](/concepts/how-it-fits/#exit-gate) accepts it. Every
[run](/concepts/how-it-fits/#run) passes through a **single result boundary** that grades the shipped
answer — there is one verifier verdict per run (`receipt.verifierVerdict`,
visible in traces as the terminal `verdict-emitted` event), not a stack of
parallel judges:

- **Always on (no opt-in):** the kernel's structural checks plus the Tier-1
  heuristic checks (semantic entropy, NLI) run on every final answer in
  *shadow mode* — recorded in the trace, never enforced. They annotate; they
  cannot flip a verdict.
- **Opt-in (`.withVerification()`):** the full 6-layer stack below
  (embeddings, LLM paraphrase, multi-source) for high-stakes outputs.

## How It Works

When verification is enabled, the execution engine runs the agent's output through up to 6 verification layers after the Think/Act/Observe loop completes. Each layer produces a score, and the results are combined into an overall confidence assessment.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withVerification()   // Enable fact-checking
  .build();

const result = await agent.run("Explain the causes of World War I");
// Output is verified before being returned
```

## Verification Layers

### Semantic Entropy

Measures word diversity and detects hedging language. High entropy (diverse vocabulary) with minimal hedging indicates confident, specific output.

**Penalizes:** "might", "could", "perhaps", "possibly", "unclear", "may or may not"

**Rewards:** Specific dates, numbers, proper nouns, and concrete claims

### Fact Decomposition

Breaks the response into atomic claims and scores each for specificity:

```text
Input:  "Paris, founded around 250 BC, is the capital of France
         and has a population of approximately 2.1 million."

Claims:
  1. "Paris was founded around 250 BC"          → confidence: 0.85
  2. "Paris is the capital of France"            → confidence: 0.95
  3. "Paris has a population of ~2.1 million"    → confidence: 0.80
```

Claims with dates, numbers, and proper nouns score higher. Weasel words ("some say", "it is believed") reduce confidence.

### Self-Consistency

Checks whether statements within the response contradict each other. Inconsistent claims lower the overall score.

### NLI (Natural Language Inference)

Evaluates whether the response is entailed by (logically follows from) the input context. Catches hallucinated claims that aren't supported by the provided information.

### Multi-Source

Cross-references extracted claims against live web search results. When `TAVILY_API_KEY` is set, this layer:

1. Extracts atomic factual claims from the output via LLM
2. Runs a Tavily web search for each claim
3. Scores the claim as supported, contradicted, or unverifiable based on search results

```typescript
import { createVerificationLayer } from "@reactive-agents/verification";

const layer = createVerificationLayer({
  enableMultiSource: true,   // requires TAVILY_API_KEY
  // ...
});
```

### Hallucination Detection

Detects fabricated claims by comparing agent output against source context. Available in two modes:

**Heuristic mode** (no LLM cost): Extracts claims from sentences, classifies confidence (certain/likely/uncertain), and verifies via keyword overlap with source material.

**LLM mode**: Uses structured prompts for claim extraction and per-claim verification against source context. Falls back to heuristic mode on failure.

<!-- docs-skip-typecheck -->
```typescript
import {
  checkHallucination,
  checkHallucinationLLM,
  extractClaims,
} from "@reactive-agents/verification";

// Heuristic mode — fast, no LLM cost
const result = checkHallucination(agentOutput, sourceContext);
// { passed: true, hallucinationRate: 0.05, totalClaims: 8, unverifiedClaims: 0 }

// LLM mode — more accurate, uses LLM calls
const llmResult = await checkHallucinationLLM(agentOutput, sourceContext, llm);
```

**Hallucination rate** is calculated as `unverifiedClaims / totalClaims`. The default threshold is 10% — outputs with higher rates are flagged.

Each claim is classified by confidence:
- **certain** — Contains specific facts, numbers, or proper nouns
- **likely** — General factual assertions
- **uncertain** — Contains hedging language ("might", "possibly")

### Evidence Grounding (opt-in)

Separate from the post-output checks above, `.withGrounding({ mode })` verifies that **numeric figures** in the final answer are supported by the actual tool data the agent gathered, with rounding tolerance. It is **off by default**.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withTools({ builtins: true })
  .withGrounding({ mode: "block" })  // "warn" = advisory; "block" = one corrective retry then degrade
  .build();
```

`block` mode does a bounded corrective retry then degrades to a warning, it never hard-fails a correct answer. A scaffold-leak guard (catching `[STORED:]` / `_tool_result_N` placeholders echoed as the answer) is always on, independent of this setting. When the guard fires on a terminal answer, the kernel first attempts **one corrective synthesis pass** from the gathered tool data and ships the repaired answer (with `harness_synthesis` provenance) if it verifies clean; a repair that still leaks fails the run honestly with the scaffold-leak reason on the receipt. See [Builder API](/reference/builder-api/) for the full options shape.

## Verification Result

Each verification returns a `VerificationResult`:

<!-- docs-skip-typecheck -->
```typescript
{
  overallScore: 0.82,        // 0.0 to 1.0
  passed: true,              // score >= passThreshold
  riskLevel: "low",          // "low" | "medium" | "high" | "critical"
  recommendation: "accept",  // "accept" | "review" | "reject"
  verifiedAt: Date,
  layerResults: [
    {
      layerName: "semantic-entropy",
      score: 0.88,
      passed: true,
      details: "Low hedging, diverse vocabulary",
      claims: [],
    },
    {
      layerName: "fact-decomposition",
      score: 0.78,
      passed: true,
      details: "3 claims extracted, all specific",
      claims: [
        { text: "Paris is the capital of France", confidence: 0.95, source: "input" },
      ],
    },
  ],
}
```

## Configuration

```typescript
import { createVerificationLayer } from "@reactive-agents/verification";

const verificationLayer = createVerificationLayer({
  enableSemanticEntropy: true,          // default: true
  enableFactDecomposition: true,        // default: true
  enableMultiSource: false,             // default: false
  enableSelfConsistency: true,          // default: true
  enableNli: true,                      // default: true
  enableHallucinationDetection: false,  // default: false
  hallucinationThreshold: 0.10,         // 0-1, default: 0.10
  passThreshold: 0.7,                   // 0-1, default: 0.7
  riskThreshold: 0.5,                   // 0-1, default: 0.5
});
```

## Integration with Execution Engine

Verification runs at the **result boundary** — the single gate every run
passes through after the kernel's think/act/observe iterations complete. When the
verification score and risk level are computed, they're stored in the execution context metadata — accessible via lifecycle hooks (note: hooks on the `verify` [lifecycle phase](/concepts/how-it-fits/#lifecycle-phase)
fire; a `verify` [harness hook](/concepts/how-it-fits/#harness-hooks) has no emit site —
no killswitch registers it — so harness-hook-level verify handlers silently never
run):

```typescript
import { Effect } from "effect";
import { ReactiveAgents } from "reactive-agents";

const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withVerification()
  .withHook({
    phase: "verify",
    timing: "after",
    handler: (ctx) => {
      const score = ctx.metadata.verificationScore;
      const risk = ctx.metadata.riskLevel;
      console.log(`Verification: score=${score}, risk=${risk}`);
      return Effect.succeed(ctx);
    },
  })
  .build();
```

## When to Use Verification

- **High-stakes outputs** — Medical, legal, financial content where accuracy matters
- **Research tasks** — When the agent synthesizes information from multiple sources
- **User-facing content** — Blog posts, reports, summaries that will be published
- **Compliance** — When you need an audit trail showing output was checked

Verification adds latency (one extra analysis pass) but catches hallucinations and vague responses before they reach users.

## What's Next

- [Guardrails](/guides/guardrails/) — safety checks before generation; verification checks after
- [The Process Model](/features/process-model/) — how a verification verdict surfaces in the trust receipt
- [Production Checklist](/guides/production-checklist/) — when to enable verification in a production deployment
