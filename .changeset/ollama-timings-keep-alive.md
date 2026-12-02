---
"@reactive-agents/llm-provider": patch
---

Ollama calls now report where their wall time went, and `keep_alive` is configurable.

- `CompletionResponse.timings` (and the stream's `usage` event `timings`) carry the server-measured split in milliseconds: `loadMs` (model load), `prefillMs` (prompt evaluation), `decodeMs` (output generation, thinking included) and `totalMs`. The new provider-neutral `ProviderTimings` type is exported. Ollama fills it from `load_duration`, `prompt_eval_duration`, `eval_duration` and `total_duration`. Providers that do not report durations omit the field.
- New `LLMConfig.ollamaKeepAlive` (duration string, seconds, `0` to unload after each call, negative to keep the model loaded). It applies to `complete()`, `stream()` and `completeStructured()`, and `createLLMProviderLayer` accepts it in `modelParams`. The default stays `"5m"`.
