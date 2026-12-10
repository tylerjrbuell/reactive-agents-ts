---
"@reactive-agents/runtime": patch
---

`run()` and `runStream()` now derive their terminal outcome through one shared path. `AgentStreamCompleted.success` reports the run's real success (it was always `true`, so the `stream.completed` metric over-counted successes). `StreamError` gains optional `terminatedBy` and `outcome` (an input-guardrail block reports `guard_stop`). A durable streamed run's trust receipt now carries `configHash`, as `run()`'s does. Public returns and throws are unchanged: a bare builder's `run()` still rejects on `llm_error`, `max_iterations` and `guard_stop`, and `runStream()` still completes with `success: false`.
