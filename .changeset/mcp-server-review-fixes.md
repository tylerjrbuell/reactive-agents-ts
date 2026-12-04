---
"@reactive-agents/mcp-server": patch
---

`steer_run` now checks `runId` against the same pattern as `run_agent` and refuses `text` longer than 4000 characters at the MCP edge, in both the advertised input schema and the handler. A bad value is an `InvalidParams` error and is never echoed. `run_agent` with `include: ["extra"]` can no longer let `extra` carry the reserved keys `receipt`, `sources`, `tool_calls`, `unknowns`, `answer` or `runId`, so typed fields stay intact and outputSchema validation holds.
