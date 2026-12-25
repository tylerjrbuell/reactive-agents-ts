---
"@reactive-agents/core": minor
"@reactive-agents/ui-core": minor
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

A tool call that the approval judge hands to a person now leaves a trail. When the judge escalates, is not sure enough, fails or runs out of time, the run ledger records its decision, reason, latency and model (when known) before the run pauses. The `ApprovalJudged` event has an optional `taskId` that names the run, so Cortex chat keeps it. The run view in Cortex lists these judgments. ui-core adds `foldApprovalJudgments` with the types `ApprovalJudgmentRow`, `ApprovalJudgmentDecision` and `ApprovalJudgmentTier`.
