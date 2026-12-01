---
"@reactive-agents/core": minor
---

Core now carries the contracts for real-time run control. `RunControllerLike` gains an optional `onInterruption(listener, { pause? })` that notifies the kernel the moment a stop or terminate (and optionally a pause) is requested, so in-flight model and tool work can be cut off instead of waiting for the next iteration boundary. A new `RunControlKind` type (`"pause" | "stop" | "terminate"`) names the verbs. Tool effects can now end `"interrupted"` (`ToolEffectOutcome` and `ToolEffectRecord.status`). Two new events, `RunControlRequested` and `RunControlApplied`, record when a verb was asked for and when the run honored it, with `latencyMs`, so UIs and audits can show control latency. All additions are optional or new members; existing controllers compile unchanged.
