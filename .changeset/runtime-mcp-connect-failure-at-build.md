---
"@reactive-agents/runtime": minor
"reactive-agents": minor
"@reactive-agents/tools": minor
---

**Breaking:** `.build()` / `.buildEffect()` now rejects when an MCP server fails to connect. Migration: handle the error at `build()` (it is a typed `MCPConnectionError`), not in `run()`.

Before, `build()` resolved, every `run()` rejected with a wrapped error, and `dispose()` rejected again with the same late connect error. Agents with MCP servers now connect them during `build()`; agents without MCP servers are unchanged. This applies to every transport (HTTP, SSE, stdio, docker). `MCPConnectionError` carries `serverName`, `transport`, `status` (the HTTP status seen, e.g. 401) and `reason: "auth-required"` when the server needs a sign-in, so hosts no longer parse the message.
