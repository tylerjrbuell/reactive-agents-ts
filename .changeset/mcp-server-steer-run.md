---
"@reactive-agents/mcp-server": minor
---

A served agent can now list an optional `steer_run` MCP tool. Pass the new `steer` option (a `(runId, text) => Promise<{ accepted, id?, reason? }>` function, such as `agent.steer`) to `createAgentMcpServer` or `serveAgentMcpHttp`, and callers can send a steering message to a live run; the receipt comes back as `structuredContent`. The tool is off by default: without `steer`, the tool list is exactly `run_agent`. The transport's authentication is the only gate, so enable it only where every authenticated caller may direct the agent.
