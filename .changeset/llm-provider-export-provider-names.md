---
"@reactive-agents/llm-provider": patch
---

`@reactive-agents/llm-provider` now exports the provider name lists: `LLM_PROVIDER_LAYER_NAMES` (names with a built-in provider layer), `LLM_PROVIDER_NAMES` (every name `createLLMProviderLayer` accepts: those names plus `"test"`, exactly the `validProviders` its `UnknownProviderError` carries), and the types `ProviderLayerName` and `LLMProviderName`. Code that checks a provider name up front can import these instead of keeping its own list.
