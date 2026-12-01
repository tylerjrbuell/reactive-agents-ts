---
"@reactive-agents/runtime": patch
---

`RunHandle.controlEvents()` returns the run's control timeline: one `RunControlRequested` entry when `pause()`, `stop()` or `terminate()` changes the run, and one `RunControlApplied` entry with `latencyMs` when the run honors it. Pause applies when the run freezes, stop when the loop takes its stop exit, and terminate when the run's work is interrupted. A repeated or no-op verb records nothing. `RunController` also gains `onControl(listener)` to follow the timeline live, and `onInterruption(listener)`, which fires the moment a stop or terminate (and optionally a pause) is requested so in-flight work can be raced against it.

Measured guarantees today: `terminate()` ends the stream (`StreamCancelled`) and interrupts an in-flight model call, stream or tool within 500 ms. `stop()` and `pause()` still take effect at the next kernel step, after the in-flight model call or tool call finishes. A test double that builds a `RunHandle` by hand now also needs `controlEvents`.
