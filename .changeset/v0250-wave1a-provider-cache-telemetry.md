---
"@reactive-agents/llm-provider": patch
---

Auto-derive OpenAI `prompt_cache_key` by default for OpenAI proper (preserving explicit overrides and `""` opt-out), align local/mid thinking-model `maxOutputTokens` to 8192, expose additive `prefillMsPerToken` in Ollama `ProviderTimings`, and pin Ollama `done_reason: "length"` and Anthropic `defer_loading` / prompt-cache ordering invariants.
