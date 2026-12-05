---
"@reactive-agents/llm-provider": minor
---

Add opt-in prompt-cache knobs and an Ollama context warning. `LLMConfig.openaiPromptCacheKey` sends a top-level `prompt_cache_key` on OpenAI requests; `LLMConfig.anthropicCacheTtl: "1h"` sends `cache_control: { type: "ephemeral", ttl: "1h" }` on Anthropic requests. Both are unset by default and the request bodies are unchanged. The Ollama provider now checks `/api/ps` once per (endpoint, model, `num_ctx`) in the background and logs a warning on stderr when the loaded context length is smaller than the requested `num_ctx` (Ollama truncates the prompt silently in that case); it never blocks or fails a call.
