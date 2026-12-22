---
"@reactive-agents/cost": patch
"@reactive-agents/observability": patch
"@reactive-agents/memory": patch
"@reactive-agents/verification": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/eval": patch
"@reactive-agents/reasoning": patch
---

Wave 1 differentiator hardening across cost, observability, memory, verification, reactive-intelligence, eval, and reasoning (#478–#482, #484–#486, #488):

- **Cost (#478):** Wire budget record/hydrate, pre-flight cost estimates, and cache token fields (`cacheReadInputTokens`, `cacheCreationInputTokens`).
- **Observability (#479):** Harden OTLP initialization, use dynamic package version, and enable default event redaction.
- **Memory (#480, #486):** Add optional `vec0` detection with bounded JS-cosine vector search fallback and telemetry, plus pinned core support and zero-token `tidyMemory` engine.
- **Verification (#481):** Report honest error status, add opt-in Tier-1 LLM ledger, and project C5 `RunAssessment`.
- **Reactive Intelligence (#482):** Enforce lift-rule opt-in defaults and wire non-kernel entropy subscriber.
- **Eval (#484):** Add canonical expectation vocabulary, JSON-Schema grader, and gate parity.
- **Reasoning (#485, #488):** Accumulate cache tokens on `RunBudgetMeter`, abort sandbox `toolHandlers` on cancellation, and actuate `compactionTriggerRatio`, `PlanBudgetClass` bridge, and `scaffoldingPolicy`.
