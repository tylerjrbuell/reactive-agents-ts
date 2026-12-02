---
"@reactive-agents/reasoning": patch
---

`ToolCallCompleted` events from the kernel now say when a tool call never ran and why a call failed. A call the harness refused before it ran (tool policy, a guard, no tool service, a tool that reported nothing executed) carries `notExecuted: true` and `failureKind: "not-executed"`. A call that ran and failed carries the tool's own `failureKind` (`"failed"` or `"timed-out"`) when the tool reports one. Both fields stay absent on a successful call. The plan-execute tool path sets the same fields.
