---
"@reactive-agents/cortex": patch
---

Chat Stop and Pause now follow the framework's live run-control events. "Stopping…" / "Pausing…" ends when the run publishes `RunControlApplied` (not only when the stream closes) and the composer shows the real latency ("Stopped in 230 ms"). A Pause or Stop cuts a model call at once but waits for a running tool, so when a tool holds it up the composer says so and offers Terminate, which cuts the tool too. A stream without the event ends the pending state when it closes, as before. The run-view wait note now names the running tool instead of "model or tool call".
