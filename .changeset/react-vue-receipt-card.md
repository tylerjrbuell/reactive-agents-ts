---
"@reactive-agents/react": minor
"@reactive-agents/vue": minor
---

`ReceiptCard` is now in the React and Vue bindings (`@reactive-agents/react/components`, `@reactive-agents/vue/components`), at parity with the Svelte block that shipped in 0.20.0. It shows a run's receipt: the verdict and what it grades (the run's evidence trail, never whether the answer is true), the verifier's verdict or that it did not run, how the run ended, the tools used, declared deliverables, harness interventions, recovered tool effects, provenance, the signature state, and a copy action for the raw JSON. A run with no receipt shows an empty state.

Pass the receipt (`AgentResult.receipt`, `StreamCompleted.receipt`, or a stored copy) and, when you checked it with `verifyReceipt`, the result as `signature`. Same props, labels (`DEFAULT_RECEIPT_LABELS`), markup and `data-*` hooks in all three bindings; every rule comes from ui-core's `receiptViewOf`. React takes `onCopy` and `className`; Vue emits `copy(json)` (listening replaces the clipboard write) and takes `class`. The styles ship in each binding's `styles.css` under `ra-receipt` class names and read the shared `--ra-*` tokens.
