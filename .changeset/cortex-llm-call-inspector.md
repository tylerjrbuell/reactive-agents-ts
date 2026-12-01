---
"@reactive-agents/cortex": minor
---

Cortex gains a per-LLM-call inspector. An LLM call row in the trace Timeline, an expanded loop, and the "Why it ended" evidence now open a side drawer (the same one on the run view and the chat trace) that shows the call in full: purpose, model, tokens, latency, the response and tool calls, the tools the model was allowed to call, the harness signals it saw (recovery nudges, redirects, whether each was rendered and followed), the system prompt and the message thread, each compared with the previous call so a changed prompt, tool surface or signal stands out. Step between calls with J/K or the arrow keys. Older or partial traces show "not recorded" for missing parts. This replaces the raw JSON dump an LLM call row used to expand to.
