---
"@reactive-agents/runtime": minor
---

A finished run now publishes `RunReceiptRecorded` on the event bus, carrying the same trust receipt as `AgentResult.receipt` (or `StreamCompleted.receipt` for `runStream()`). Observers such as a Cortex reporter can read the receipt without holding the result. It fires once per terminal run that has a receipt and never for a run paused for approval or interaction.
