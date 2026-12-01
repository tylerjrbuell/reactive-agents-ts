---
"@reactive-agents/cortex": minor
---

The Context tab (run inspector and chat inspector) and the LLM call inspector now show where the context window went. A per-loop stacked chart plots each model call's context against the model's window, a donut breaks the picked call into system prompt, injected guidance, conversation history, tool results and the model's own turns (with a table fallback), and inline findings flag a call at 80% of the window or more (naming the largest contributor), repeated identical tool results, one tool result dominating a call, and a clipped system prompt, each linking to the call. The numbers are labelled "estimated" (about four characters per token over the traced text); tool schemas, skills and recalled memory show "not recorded". The view model carries a source marker so exact counts from the framework can replace the estimate with no UI change.
