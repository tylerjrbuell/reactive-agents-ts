---
"@reactive-agents/mcp-server": patch
---

An agent served over MCP now reports the `@reactive-agents/mcp-server` package version as `serverInfo.version` in the `initialize` handshake, instead of `0.0.0`. The version is inlined at build time from the package's `package.json`, so it tracks each release. Pass `version` to `createAgentMcpServer` to advertise your own.
