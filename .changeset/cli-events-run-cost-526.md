---
"@reactive-agents/runtime": patch
"@reactive-agents/cli": patch
---

`rax run --events jsonl` now emits the run's root `RunCostFinalized` event, and `runStream`'s `StreamCompleted.metadata.costComplete` is always an explicit boolean (#526).
