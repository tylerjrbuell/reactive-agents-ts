---
"@reactive-agents/svelte": minor
---

New `ReceiptCard` in `@reactive-agents/svelte/components`: draws a run's receipt from `AgentResult.receipt` or `StreamCompleted.receipt`. Props: `receipt`, `signature` (the result of your own `verifyReceipt` check), `redacted` (the copy had a secret value removed by its store), `noneReason` (why there is no receipt, shown in the empty state), `labels`, `onCopy`, `class`. The verdict line says it grades the evidence trail, not whether the answer is true; an unsigned receipt says so and shows how to sign and verify; a copy action gives the raw JSON; a run with no receipt shows an empty state. The card makes no request and checks no signature itself. Svelte only in this release: `@reactive-agents/react` and `@reactive-agents/vue` export the shared `DEFAULT_RECEIPT_LABELS` but have no `ReceiptCard` yet (planned for 0.20.1).
