---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
---

The trace `llm-exchange` record now carries the harness-written message tail as its own field, `context.harnessTail`, so the resource meter line no longer disappears behind the 2000-char cut of `messages[].content` (#356). The field is optional and additive: older traces decode unchanged. The tail is kept from the end when longer than 4000 chars, so the meter (its last line) always survives. Bulk message content is still cut at 2000 chars.
