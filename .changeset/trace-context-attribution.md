---
"@reactive-agents/trace": minor
---

`llm-exchange` trace events can now carry per-call context attribution. The new fields are `callId`, `contextWindow`, `toolSchemas` (per-tool wire sizes, with full bodies only when the hash changes) and `context` (sizes per section, plus the items dropped, compacted, compressed or spilled). `tool-call-start`, `tool-call-end` and `signal-rendered` gain an `llmCallId` link to the exchange.

All fields are optional, so older traces read unchanged. New readers: `exchangePurpose`, `cachedInputTokens` (returns `undefined` when the provider reported no cache count, never 0), `apportionSectionTokens`, `resolveToolSchemaBodies` and `exchangeByCallId`.

Fix: the W2 `promptPrefixHash` and `toolSurfaceHash` now reach the trace. The kernel published them, but the trace dropped them.
