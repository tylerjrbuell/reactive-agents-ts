---
"@reactive-agents/core": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

`run()`, `runStream()`, trust receipts, and `AgentCompleted` now all read the kernel's one reconciled `TerminalOutcome` instead of recompiling the run contract or scanning `reasoningSteps`.

The kernel's terminal mint (`finalizeStrategyResult`) now records the run's graded deliverables, substantive ledger tool calls, harness interventions, and any `OutputContains` answer-section deliverable pointers directly on `TerminalOutcome`, and `AgentCompleted.outcome` carries those additive fields. The runtime folds its own authority into that outcome once during run finalization (re-evaluating only `OutputContains` answer-section deliverables if a post-kernel stage altered the shipped output, such as verification `onReject: "block"`), attaches the folded outcome to `TaskResult`, and reads it across `run()`, `runStream()`, trust receipts, and success invariants. `metadata.toolCalls` now reads `tool-invocation` entries from the run ledger rather than scanning `reasoningSteps`.
