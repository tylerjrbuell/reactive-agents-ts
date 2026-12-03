---
"@reactive-agents/core": patch
---

`ToolCallStarted` and `ToolCallCompleted` gain an optional `initiator?: "harness"` field. It marks a tool call the harness made on its own with no model reply behind it (for example input prefetch reading files before the first model call). Absent means the model requested the call or the emitter does not say. Existing producers are unchanged.
