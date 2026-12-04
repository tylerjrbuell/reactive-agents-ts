---
"@reactive-agents/core": minor
---

Add the `RunReceiptRecorded` event to `AgentEvent`: a finished run's `TrustReceipt` as a bus event (`taskId`, `agentId`, `receipt`, `timestamp`, optional `redacted`). The tag and payload match what Cortex already stores, so a reporter can forward the receipt of a run it did not start. The runtime publishing it at the end of a run lands separately.
