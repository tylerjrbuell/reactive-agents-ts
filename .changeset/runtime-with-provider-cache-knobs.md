---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

`.withProvider()` accepts two opt-in prompt-cache options. `openaiPromptCacheKey` sends a `prompt_cache_key` on every OpenAI request so calls that share a prefix route to the same cache. `anthropicCacheTtl: "1h"` requests Anthropic's 1-hour prompt cache (billed at a higher write rate than the default 5 minutes). Both are unset by default and the request bodies are unchanged. They are ignored by other providers and not inherited by fallback providers. `ProviderConfig` is the shared type for `.withProvider()` connection settings.
