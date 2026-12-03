---
"@reactive-agents/reasoning": patch
---

Input prefetch's file reads now publish `ToolCallStarted` and `ToolCallCompleted` with `initiator: "harness"`, so consumers can tell a call the harness made on its own from one the model requested. Model-requested calls carry no `initiator`. Nothing the model sees changes.
