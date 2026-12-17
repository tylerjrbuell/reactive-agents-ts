---
"@reactive-agents/a2a": patch
"@reactive-agents/runtime": patch
---

Canceling an A2A task now stops the agent run (#383).

`tasks/cancel` used to mark the task `canceled` while the run behind it kept going in a detached fiber, still calling the model and tools. The A2A HTTP server now holds each running executor by task id. `tasks/cancel` writes `canceled` first, so a late completion still cannot overwrite it, and then interrupts that executor, for blocking and non-blocking `message/send` alike. A blocking caller gets the `canceled` task back. `stop()` on the server interrupts every executor still running. `agent.serveA2A()` (and `rax serve`) forward that interrupt as `run(input, { taskId, signal })`, so the run terminates, publishes `AgentTerminated` and makes no further model calls. Agents built with `.withDurableRuns()` do not honor the signal yet.

`createTaskHandler` takes an optional third argument, a `FiberMap` that holds the executors; without it, behavior is unchanged.
