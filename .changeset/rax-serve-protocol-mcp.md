---
"@reactive-agents/cli": minor
---

`rax serve --protocol mcp` serves an agent to MCP hosts (Claude Code, Claude Desktop, Cursor, Codex) as one tool, `run_agent`. `--transport http` (the default) calls `agent.serveMCP()`, binds `http://127.0.0.1:3001/mcp` unless `--port` says otherwise, and prints the URL with a host config snippet; `RA_MCP_HOST` sets the bind address and `RA_MCP_TOKEN` a static bearer token (required off loopback; the snippet names the header, never the token). `--transport stdio` lets the host spawn `rax serve --agent agent.json --protocol mcp --transport stdio`: stdout carries only MCP messages, every banner, warning and agent log goes to stderr, and the process exits 0 when the host closes stdin. `--protocol` defaults to `a2a`, so existing `rax serve` commands are unchanged. Invalid values, `--transport stdio` without `--protocol mcp`, and `--port` with stdio exit 2. OAuth needs the programmatic `agent.serveMCP()` API.
