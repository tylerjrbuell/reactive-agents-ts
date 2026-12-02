---
"@reactive-agents/llm-provider": patch
---

`CompletionRequest` accepts an optional `seed` for best-effort reproducible decoding. Ollama sends it as `options.seed` on `complete()`, `stream()` and `completeStructured()`; OpenAI and its compatible providers (Groq, xAI) send it as the top-level `seed`. Anthropic, Gemini, LiteLLM and the test provider ignore it. GPU and server-side nondeterminism can still make outputs differ. Without a seed the request on the wire is unchanged.

For a whole run, set `LLMConfig.defaultSeed`: pass `{ seed }` in `createLLMProviderLayer`'s model options or set the `LLM_DEFAULT_SEED` environment variable (integers only; other values are ignored). Providers use it when a request has no `seed` of its own; a request's `seed` always wins.
