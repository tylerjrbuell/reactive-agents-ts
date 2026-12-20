---
"@reactive-agents/guardrails": minor
---

Add a typed, scoped `CustomDetector` API (`"input" | "output" | "both"`, defaulting to `"both"`) on `GuardrailConfig` / `GuardrailService` while keeping `GuardrailConfigSchema` strictly serializable. Add `enableOutputChecks` (default `true` in `defaultGuardrailConfig`) so output checks are explicitly opt-outable, and add a zero-token `checkOutput` ablation test suite.
