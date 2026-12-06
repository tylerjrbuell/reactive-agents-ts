---
"@reactive-agents/llm-provider": patch
---

A hosted model with no built-in capability row keeps the context window its provider stated, across restarts.

When a hosted provider rejects a request as too long and states the limit (OpenAI-style "maximum context length is N tokens", Anthropic "prompt is too long: X tokens > N maximum", Gemini "exceeds the maximum number of tokens allowed (N)"), that window is now also saved in the capability store (`~/.reactive-agents/capabilities/`, or `REACTIVE_AGENTS_CAPABILITY_STORE_DIR`). The next build loads it during capability discovery (`primeCapability`), so the model resolves to that window (`source: "inferred"`, not provisional) instead of starting over from the provisional 128,000-token guess. A fresh discovery answer, a built-in row and a declared `numCtx` still win. LiteLLM windows and output-only limits are not stored.

Model listings from any OpenAI-style host now report a window when the entry states `context_window` or `context_length` (OpenRouter-style hosts), not only Groq's. OpenAI's own listing states neither, so OpenAI entries are unchanged.
