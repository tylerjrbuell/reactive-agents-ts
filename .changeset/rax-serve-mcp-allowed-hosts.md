---
"@reactive-agents/cli": patch
---

`rax serve --protocol mcp` reads `RA_MCP_ALLOWED_HOSTS`, a comma-separated list of hostnames accepted in the `Host` header, and passes it to `agent.serveMCP({ allowedHosts })`. A wildcard bind (`RA_MCP_HOST=0.0.0.0` or `::`) needs it for DNS-rebinding protection; without it `rax serve` now exits 2 with a message naming the variable instead of failing with a stack trace. `--transport stdio` now runs through `agent.serveMCP({ transport: 'stdio' })`, so stdio and HTTP hosts share one executor, decline message and default tool description. The CLI no longer depends on `@reactive-agents/mcp-server` or `@modelcontextprotocol/sdk` directly.
