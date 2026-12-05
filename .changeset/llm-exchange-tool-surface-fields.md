---
"@reactive-agents/core": patch
---

`LLMExchangeEmitted` gains two optional fields: `toolIndex` (the tool index text, recorded apart from the capped `systemPrompt`) and `toolSurfaceChange` (the trigger and added/removed tool names behind a change in the wire tools array). Additive; existing producers and consumers are unaffected.
