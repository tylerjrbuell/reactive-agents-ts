---
"@reactive-agents/runtime": patch
---

Abandoning a stream from `engine.executeStream()` without a run controller now stops the run.

The stream's producer (the run itself) used to be a detached fork. Only a run controller's abort could stop it, so a caller that stopped consuming without one left the run going: further model calls, tool calls and side effects until it finished. The run is now forked into the stream's own scope, so closing the stream for any reason (consumer interrupted, early break, abort, agent dispose) interrupts it. A run that already delivered its terminal event (`StreamCompleted` or `StreamError`) is not treated as cut: its tail (the `AgentStreamCompleted` publish, active-run release, sub-agent close) still completes, and no terminate cleanup runs. A fully drained stream now ends after that tail, not before.

`agent.runStream()` behaves as before for callers, with one timing change: the run starts when the stream is first consumed rather than when `executeStream` returns. `runStream()` starts consuming at once, so `onRunId` still fires before the first event. A `runStream()` aborted before consumption begins now creates no durable run row.
