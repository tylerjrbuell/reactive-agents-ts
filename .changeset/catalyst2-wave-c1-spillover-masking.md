---
"@reactive-agents/core": patch
"@reactive-agents/memory": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/tools": patch
---

Catalyst 2.0 Wave C-1: remove zero-caller dead abstractions, flatten `createMemoryLayer` boot fan-out, unify disk spillover onto the canonical `.rax/runs/<runId>/obs/` store, remove `scratchpad-sync.ts`, and calibrate `observationMasking` defaults (`keepRecentToolResults: 2`, `batchStride: 2`, `minCharsToMask: 1500`, `cloudMinPromptTokens: 2000`) with full `recall` restorability and KV-cache prefix stability.
