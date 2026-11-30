---
"@reactive-agents/runtime": patch
---

An MCP server that fails to connect now fails `.build()` / `.buildEffect()` with the typed `MCPConnectionError` (`serverName`, `transport`, `status`, and `reason: "auth-required"` for a server that answers 401 and needs a sign-in). Before, `build()` resolved, every `run()` rejected with a wrapped error, and `dispose()` rejected again with the same late connect error. Agents with MCP servers now connect them during `build()`; agents without MCP servers are unchanged. This applies to every transport (HTTP, SSE, stdio, docker).
