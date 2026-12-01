---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

New `agent.serveMCP(options?)` serves an agent to MCP hosts (Claude Desktop, Claude Code, Cursor, Codex) as one tool, `run_agent`.

- **HTTP (default).** Streamable HTTP, returning `{ port, url, stop() }` once the port is bound. Defaults: `http://127.0.0.1:3001/mcp`, server name and tool title from `.withName()`, and a generic tool description. Options: `port`, `hostname`, `token`, `name`, `description`, `toolName`, `path`, `allowedHosts`, `allowedOrigins`. The bearer `token` guards the HTTP request only: it never reaches the run, its tools or its events.
- **stdio.** `agent.serveMCP({ transport: 'stdio' })` serves hosts that spawn a command, and returns `{ stop() }` once connected. Options: `name`, `description`, `toolName`, and `stdin`/`stdout` streams (default `process.stdin`/`process.stdout`). stdout carries protocol messages only, so send logs to stderr or pass a dedicated `stdout` stream. Both transports use one executor, so the tool name, default description and decline message match.
- **OAuth.** `agent.serveMCP({ oauth })` serves the agent as an OAuth 2.1 resource server over HTTP. Pass `McpOAuthOptions` (`resource`, `authorizationServers`, and `jwksUri` or a custom `verifier`): requests need an access token minted for `resource`, and unauthenticated requests get 401 with an RFC 9728 `resource_metadata` challenge. The access token never reaches the agent. `oauth` and `token` are mutually exclusive; passing both rejects with `McpServerConfigError`.
- **Errors stay private.** A run that declines (`success: false`) reaches the host as `isError: true` with "Agent declined to complete the task: <reason>", the wording `agent.serveA2A()` gives an A2A caller. A run that fails with an `error`, or whose `run()` rejects, reaches the host as the generic tool error "Agent run failed"; the detail goes to the `onError` option, which defaults to one line on stderr.
- **Cancel stops the run.** The MCP call's abort signal (a host cancel, a closed connection, or `stop()`) is passed to `run()`, which interrupts the run. Agents built with `.withDurableRuns()` and `run(input, { plan })` runs do not honor it yet.
- **Bounded work.** `maxConcurrentRuns` (default 4; over HTTP the limit spans all requests) and `onError` work on both transports.

New exported types (from `@reactive-agents/runtime` and `reactive-agents`): `ServeMcpOptions` (with an optional `transport: 'http'`), `ServeMcpHandle`, `ServeMcpStdioOptions`, `ServeMcpStdioHandle`, `ServeMcpRunOptions`, `McpOAuthOptions`, `OAuthTokenVerifier`, `AuthInfo`, `ServeA2AOptions`, `ServeA2AHandle`.
