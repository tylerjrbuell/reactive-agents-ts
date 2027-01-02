---
"@reactive-agents/core": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

A chat run whose tools worked but had no deterministic check configured now reads **Tool-backed** instead of an amber "Partially grounded" warning. Amber warnings name the actual evidence gap. The receipt gains an optional `evidenceGaps` field, and `@reactive-agents/ui-core` exports `isCleanToolBackedReceipt`. The receipt verdict is unchanged: a run is only `tool-grounded` when a deterministic check verified it.

In Cortex, `peer.send` and `peer.reply` fill in the sender with the calling Bot when `fromBotId` is omitted, refuse another Bot's id from the `cortex` tool, and report every invalid field in one error.
