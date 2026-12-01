---
"@reactive-agents/runtime": patch
---

A run that pauses at a tool approval or a pending user interaction now publishes a `RunPaused` event (gate, tool name or interaction kind, iterations so far, duration, run-tree ids). Recorded traces now contain a `run-paused` event for the pause, so the paused segment no longer reads as incomplete. A paused run still publishes no `AgentCompleted` or `TaskCompleted`: the resumed run publishes them when it ends.
