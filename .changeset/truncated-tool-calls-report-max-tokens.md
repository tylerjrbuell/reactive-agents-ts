---
"@reactive-agents/llm-provider": minor
---

A reply cut off at the output budget now reports `stopReason: "max_tokens"` even when it contains tool calls. Before, OpenAI, Groq, xAI, LiteLLM, Gemini and Ollama reported `"tool_use"`, so a tool call whose arguments were cut mid-JSON looked complete and the run never raised its output budget. Anthropic, Gemini and Ollama also return a cut-off `stopReason` on `stream()` now, matching `complete()`; the OpenAI and LiteLLM streams now report their stop reason at all. In `complete()` results, the last tool call of a cut-off reply carries `truncated: true` when its arguments may be incomplete. Do not run that call as-is.
