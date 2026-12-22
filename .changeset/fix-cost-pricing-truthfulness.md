---
"@reactive-agents/llm-provider": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Fix cost and pricing truthfulness (#524, #530):
- Count every structured-output extraction and retry LLM call in `TokenUsage` stream events, `StreamCompleted.metadata`, and `RunCostFinalized` by running streaming `outputSchema` extraction inside `executeStream` under `withPostRunCost` and forwarding `traceContext` in `groundedExtract` (#524).
- Honor explicit user pricing (`pricingRegistry` / `.withModelPricing()`) on Ollama/local provider `complete()`, `stream()`, and `completeStructured()` calls with `priceSource: "user"` so local runs book user rates and strict cost ceilings accumulate across calls, while preserving the `$0` `price-book` default when unconfigured (#530).
