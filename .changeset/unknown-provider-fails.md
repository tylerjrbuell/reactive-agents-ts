---
"@reactive-agents/llm-provider": patch
---

An unknown provider name no longer runs on local Ollama. `createLLMProviderLayer` and `createLLMProviderLayerWithConfig` used to send any name they did not recognize (for example the typo `"anthroipc"`) to the local provider. The layer they return now fails when built with `UnknownProviderError`, whose `provider` field holds the name you passed and whose `validProviders` field lists the accepted names. Every known name (`anthropic`, `openai`, `ollama`, `gemini`, `litellm`, `groq`, `xai`, and `test` for `createLLMProviderLayer`) resolves as before. `UnknownProviderError` is exported from `@reactive-agents/llm-provider`.
