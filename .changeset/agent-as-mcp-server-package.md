---
"@reactive-agents/mcp-server": minor
---

New package `@reactive-agents/mcp-server`: expose an agent to MCP hosts (Claude Desktop, Cursor, Codex) as one tool, `run_agent`, with a single `input` string argument. `createAgentMcpServer({ name, description, executor })` works over any MCP transport (stdio, in-memory, your own HTTP). `serveAgentMcpHttp(...)` serves it over stateless streamable HTTP at `/mcp`, through `secureServe`: it binds `127.0.0.1` by default, refuses a non-loopback bind without a `token`, and checks a bearer token when one is set. It also blocks DNS rebinding: an unknown `Host` gets 403, and so does any `Origin` not in `allowedOrigins`. The agent arrives as an injected executor and receives only the input and an abort signal, never the bearer token. A run that fails or throws reaches the host as `isError: true`, and the server keeps serving. `agent.serveMCP()`, `rax serve --protocol mcp` and OAuth resource-server mode follow in later releases.
