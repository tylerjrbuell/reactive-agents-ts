---
"@reactive-agents/runtime": minor
---

Run control is now visible on the EventBus and in the durable journal.

- Every `pause()`, `stop()` and `terminate()` on a streamed run publishes `RunControlRequested` when it is called and `RunControlApplied` when the run honors it, both with the run's `taskId`. `RunControlApplied` carries `requestedAt`, `appliedAt` and `latencyMs`, so an audit log can show how long the run took to obey. Subscribe with `agent.subscribe()` or `agent.on("RunControlApplied", …)`. These are the same entries `RunHandle.controlEvents()` returns.
- The same two events now appear on `runStream()` as `AgentStreamEvent`s (`RunControlRequested { kind, requestedAt }`, `RunControlApplied { kind, requestedAt, appliedAt, latencyMs }`) at every stream density. A UI can show "stopping…" or "paused" the moment the run obeys, without waiting for the stream to end. The applied event always comes before the terminal event. For a terminate, the pair comes just before `StreamCancelled`.
- A tool call that a pause, stop or terminate cuts off is recorded in a durable run's journal with status `interrupted` and the verb (`ToolEffectRow.interruptKind`). Existing run stores gain the column on open.
- Resume treats an `interrupted` call like an `executing` one: the side effect may have happened, so the recorded result is never reused, the resumed run calls the tool again, and the trust receipt marks it `ambiguous-then-replayed`.
- After `terminate()`, the stream's `StreamCancelled` now arrives only once the run's in-flight work has been interrupted (bounded at 1 s). Previously, `StreamCancelled` could arrive before the terminate's `RunControlApplied` was recorded, so `controlEvents()` read right after the stream ended could miss it.
- `pause()` and `stop()` now cut an in-flight model call; the call is issued again after `resume()`. A running tool is waited for. Only `terminate()` cuts a running tool.
- `RunControlKind` exported from runtime is now core's type (same three verbs).
