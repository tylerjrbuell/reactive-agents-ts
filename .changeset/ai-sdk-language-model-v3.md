---
"@reactive-agents/llm-provider": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add Vercel AI SDK 6 (`LanguageModelV3` / `@ai-sdk/provider` v3) support to the `"ai-sdk"` provider bridge while preserving full backward compatibility with `LanguageModelV2` (AI SDK 5).

- Accept both `specificationVersion: "v2"` and `"v3"` models in `AiSdkProviderLive` and widen the optional `@ai-sdk/provider` peer dependency range to `^2.0.0 || ^3.0.0`.
- Handle V3 `{ unified, raw }` finish reasons across `complete()`, `stream()`, and `completeStructured()`.
- Map V3 nested `inputTokens` (`total`, `noCache`, `cacheRead`, `cacheWrite`) and `outputTokens` (`total`, `text`, `reasoning`) to `TokenUsage`, including `cacheReadInputTokens`, `cacheCreationInputTokens`, and `reasoningTokens`, and accurately price cached V3 calls from the PriceBook when `noCache` is reported.
- Pin both real `LanguageModelV2` and `LanguageModelV3` types from `@ai-sdk/provider` at compile time.
