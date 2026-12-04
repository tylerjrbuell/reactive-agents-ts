---
"@reactive-agents/runtime": patch
---

`serveMCP({ steering: true })`: a `run_agent` call that carries a caller `runId` now runs as a streamed run under that id, so `steer_run` with the same id reaches the live run and the run applies the steering message at its next iteration boundary (it answered `no-live-run` before). `runStream()` accepts an optional `taskId`. A call without a `runId` is unchanged.
