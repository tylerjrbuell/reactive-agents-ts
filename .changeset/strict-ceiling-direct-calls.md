---
"@reactive-agents/reasoning": patch
---

The strict cost ceiling (`.withBudget({ costLimit, strict: true })`) now also covers the model calls a strategy makes directly, outside the kernel think step (plan synthesis, critique, extraction, classification, decomposition). They go through the same gateway (`gatewayComplete`) and are priced by the same rule as a think call: estimated prompt tokens plus `maxTokens` at the output rate, against the run's remaining `costLimit`. A call that does not fit has its `maxTokens` lowered. A call nothing fits, or one with no known price, is not sent and fails with an `LLMError`; the refusal is recorded on the run meter, and the kernel's next pre-call check ends the run `budget_exceeded`. Without `strict`, behavior is unchanged.
