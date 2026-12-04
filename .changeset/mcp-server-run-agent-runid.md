---
"@reactive-agents/mcp-server": patch
---

`run_agent` accepts an optional `runId` argument (1-128 characters of letters, digits, `_`, `.`, `:`, `-`). The server passes it to the `AgentExecutor` as `context.runId` and echoes it in `structuredContent.runId` when the executor reports none, so a caller can `steer_run` the run it started. A malformed `runId` is an `InvalidParams` error that never echoes the value.
