---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
"@reactive-agents/cortex": patch
---

Propagate posture/policy refusal `failureKind: "refused"`, `policyRefused: true`, and deterministic `refused` check rows from kernel tool execution through runtime trust receipts into Cortex UI (`TurnReceiptPill` renders `Refused by policy` without misleading red crash toasts), suppress spurious `Ungrounded` banners under `AgentMessageCard`, live-refresh Bot Inspector Home `Completed` runs from canonical WS events, promote `ReceiptChecksPanel` above `Signature`/`Provenance` in `ReceiptCard`, and auto-mark focused `/chat` sessions read on turn completion.
