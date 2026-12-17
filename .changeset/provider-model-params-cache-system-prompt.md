---
"@reactive-agents/llm-provider": patch
---

`ProviderModelParams` now accepts `cacheSystemPrompt`. `createLLMProviderLayer` copies it into `LLMConfig.cacheSystemPrompt`, and the provider fallback chain carries it through its `defaults`. This lets a builder opt in to the system-prompt cache breakpoint. It stays off unless set.
