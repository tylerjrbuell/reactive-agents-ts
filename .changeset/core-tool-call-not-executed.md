---
"@reactive-agents/core": patch
---

`ToolCallCompleted` gains two optional fields: `notExecuted` (the call never reached the tool's interpreter or backend) and `failureKind` (`"not-executed" | "failed" | "timed-out"`, exported as `ToolCallFailureKind`). Traces can now show a tool call that never ran and why a failed call failed. Existing producers are unchanged.
