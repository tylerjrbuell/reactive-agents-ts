---
"@reactive-agents/llm-provider": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Configurable Anthropic 1-hour prompt-cache TTL via `.withModel({ model, cacheTtl })` and agent files, plus TTL-aware cache-write pricing (#306). `.withModel({ model, cacheTtl: "5m" | "1h" })` (and `.withModel(model, { cacheTtl })`) sets the Anthropic prompt-cache TTL and round-trips through `AgentConfig` and portable Open Agent Spec files (`cacheTtl`). Anthropic usage extraction now attributes cache creation tokens to 5-minute vs 1-hour pools (`cacheCreation5mInputTokens` and `cacheCreation1hInputTokens` on `TokenUsage`, using `usage.cache_creation` when reported and falling back to the configured `cacheTtl`) so `anthropicBillableUsage` and `PriceBook` price 1-hour cache writes at `cacheWrite1h`.
