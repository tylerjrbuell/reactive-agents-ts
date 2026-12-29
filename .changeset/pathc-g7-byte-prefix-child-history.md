---
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Byte-stable request prefix (G7). The per-turn `Goal:` line and the harness-status tail now ride in their own trailing request-only user message instead of the system prompt or an earlier turn, so the system prompt and every prior message stay byte-identical across iterations and chat turns. A continued sub-agent now resumes from its exact prior message history (follow-up appended at the end) instead of a flattened 6,000-character text summary, keeping local KV caches and cloud prefix caches warm.
