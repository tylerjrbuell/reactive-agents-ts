---
"@reactive-agents/llm-provider": patch
---

The optional `openai` SDK dependency moves from `^4.70.0` to `^7.71.0`. The OpenAI, Groq, xAI and LiteLLM adapters behave as before. The old SDK declared an optional `zod` 3 peer; the new one accepts `zod` 3.25 or 4, and `zod` is not installed unless your app already depends on it. Closes the `llm-provider` part of #309.
