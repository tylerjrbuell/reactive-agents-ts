---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

New `agent.serveMCP(options?)` serves an agent to MCP hosts (Claude Desktop, Cursor, Codex) as one tool, `run_agent`, over streamable HTTP. It returns `{ port, url, stop() }` once the port is bound. Defaults: `http://127.0.0.1:3001/mcp`, server name and tool title from `.withName()`, and a generic tool description. Options: `port`, `hostname`, `token`, `name`, `description`, `toolName`, `path`, `allowedHosts`, `allowedOrigins`. A run that declines (`success: false`) reaches the host as `isError: true`, with the same message `agent.serveA2A()` gives an A2A caller. The bearer `token` guards the HTTP request only: it never reaches the run, its tools or its events. Limitation: `run()` takes no abort signal, so a host that cancels the call does not stop the run. New exported types: `ServeMcpOptions`, `ServeMcpHandle`, `ServeA2AOptions`, `ServeA2AHandle`.
