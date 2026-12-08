---
"@reactive-agents/runtime": patch
---

`run_agent` over MCP now refuses a caller `runId` that is malformed, live on this server, or live elsewhere in the process with one identical answer (`Invalid runId.`). Before, "runId is already in use." and "Invalid runId." differed, which let a caller learn that a well-formed run id was live.
