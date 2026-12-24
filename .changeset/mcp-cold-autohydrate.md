---
"@reactive-agents/tools": patch
---

`ToolService.execute` now connects a cold lazy MCP server in one hop (#326).

A new optional `ToolService.registerLazyMCPServer(config)` registers an MCP server without connecting it; the registration is the allowlist. When `execute` gets `<server>/<tool>` for a registered server that is not connected, it first asks `ToolPolicyGate` (side-effect-free `inspect` when available) so a deny rule such as `<server>/*` stops the call before any connect. It then connects the server once, shared across concurrent calls, and runs the tool through the normal policy and approval gates. An unknown server gives `ToolNotFoundError`, a failed connect gives `ToolExecutionError` whose `cause` is the `MCPConnectionError` (not cached, so the next call retries), and a tool missing after connecting gives `ToolNotFoundError` naming the server and tool. `connectMCPServer` and `load_mcp_server` are unchanged.
