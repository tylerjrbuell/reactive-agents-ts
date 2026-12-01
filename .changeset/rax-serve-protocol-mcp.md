---
"@reactive-agents/cli": minor
---

`rax serve --protocol mcp` serves an agent to MCP hosts (Claude Code, Claude Desktop, Cursor, Codex) as one tool, `run_agent`, through `agent.serveMCP()`. `--protocol` defaults to `a2a`, so existing `rax serve` commands are unchanged.

- `--transport http` (the default) binds `http://127.0.0.1:3001/mcp` unless `--port` says otherwise, and prints the URL with a host config snippet. `RA_MCP_HOST` sets the bind address and `RA_MCP_TOKEN` a static bearer token (required off loopback; the snippet names the header, never the token).
- `RA_MCP_ALLOWED_HOSTS` is a comma-separated list of hostnames accepted in the `Host` header (DNS-rebinding protection). A wildcard bind (`RA_MCP_HOST=0.0.0.0` or `::`) needs it: without it, `rax serve` exits 2 with a message naming the variable. On a wildcard bind the banner and host config snippet show the first allowed host. An entry with a port exits 2 with a clear message before the server starts.
- `--transport stdio` lets the host spawn `rax serve --agent agent.json --protocol mcp --transport stdio`: stdout carries only MCP messages, every banner, warning and agent log goes to stderr, and the process exits 0 when the host closes stdin.
- Invalid values, `--transport stdio` without `--protocol mcp`, and `--port` with stdio exit 2.
- `rax serve` has no OAuth flags. For remote access, use `RA_MCP_TOKEN` behind a TLS-terminating proxy, or OAuth resource-server mode from code with `agent.serveMCP({ oauth })`.
