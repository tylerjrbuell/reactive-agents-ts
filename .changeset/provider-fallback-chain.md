---
"@reactive-agents/llm-provider": minor
"@reactive-agents/runtime": minor
"@reactive-agents/judgment": patch
"reactive-agents": minor
---

Add a composable `withProviderFallback` provider/model priority chain in `@reactive-agents/llm-provider` and unify `@reactive-agents/runtime`'s `.withFallbacks(...)` builder API on top of it:

- **Composable `withProviderFallback` in `@reactive-agents/llm-provider`:**
  - Accepts ordered `{ provider, model?, apiKey?, baseUrl?, headers?, temperature?, maxTokens?, numCtx?, thinking?, cacheTtl? }` entries (plus `languageModel`, `testScenario`, or pre-built `service`/`layer` targets).
  - Automatically fails over across `complete()`, `stream()` (strictly before the first emitted content token so mid-stream output is never corrupted), `completeStructured()`, and `embed()` on `429` rate limits, quota/credit exhaustion, `5xx`/network outages, timeouts, and open circuit breakers — while preserving non-retryable caller/auth/validation errors unless `failoverOnAuth`, `failoverOnAllErrors`, or `shouldFailover` is configured.
  - Rewrites/strips `request.model` cleanly when failing over across models or providers so a fallback provider never receives the primary provider's model ID.
  - Emits `ProviderFallbackActivated` on `EventBus` (when provided) and invokes optional `onFallback` callbacks on every transition.
  - Introduces typed `LLMProviderFallbackExhaustedError` (with `attempts`, `quotaExhausted`, `quotaExhaustedProviders`, `retryAfterMs`, and `lastError`) plus `isFallbackEligibleError`, `isQuotaExhaustedError`, and `findProviderFallbackExhaustedError` so persistent bots and callers can detect full quota depletion and pause cleanly.
- **Unified `.withFallbacks(...)` in `@reactive-agents/runtime` & `reactive-agents`:**
  - Extends `.withFallbacks(...)` (keeping existing `{ providers }` backward-compatible) with an ordered priority-chain overload `.withFallbacks([{ provider, model?, ... }], options?)` and `FallbackConfigSchema.chain` / `failoverOnAuth` / `failoverOnAllErrors`, stripping secrets on `toConfig()` serialization and preserving `LLMProviderFallbackExhaustedError` across `agent.run()` boundaries.
- **Exhaustive `LLMErrors` handling in `@reactive-agents/judgment`:**
  - Handles `LLMProviderFallbackExhaustedError` in `makeLlmBackend`'s `toJudgmentError` mapping.
