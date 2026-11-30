---
title: Serve an agent over MCP
description: >-
  Put a Reactive Agents agent inside Claude Code, Cursor or Codex: agent.serveMCP() and rax serve --protocol mcp
  expose it as one run_agent tool over streamable HTTP or stdio, with loopback, token and Origin defaults.
stability: experimental
topic: mcp
related:
  - reference/cli/serve
  - guides/tools/mcp-tools
  - features/a2a-protocol
  - reference/agent-file
---

Any Reactive Agents agent can run as an [MCP](https://modelcontextprotocol.io) server. An MCP host such as Claude Code, Cursor or Codex then sees one tool, `run_agent`, with one string argument, `input`. Each call runs the agent once (`agent.run(input)`) and returns its answer as the tool result.

This is the opposite direction from [MCP tools](/guides/tools/mcp-tools/), where your agent calls other MCP servers. To serve an agent to other agents instead of MCP hosts, use [A2A](/features/a2a-protocol/).

Three ways to serve:

| Way | Transport | Use it when |
|-----|-----------|-------------|
| `rax serve --protocol mcp --transport stdio` | stdio | The host should start the agent itself. Simplest for a local coding tool |
| `rax serve --protocol mcp` | streamable HTTP | The agent runs as its own process and hosts connect to a URL |
| `agent.serveMCP()` | streamable HTTP | You build the agent in code, or need the host and origin allowlists |

The serving API is experimental: option names and HTTP defaults can change between minors.

## Serve from the CLI

The CLI serves an [agent file](/reference/agent-file/) or a flag-defined agent. Over stdio, the host starts the command:

```bash
rax serve --agent researcher.agent.json --protocol mcp --transport stdio
```

stdout carries MCP messages only; everything else `rax` and the agent print goes to stderr. On start, `rax` prints the host config on stderr with the agent file path made absolute. When the host closes stdin, `rax` stops and exits `0`.

Over HTTP, start the server yourself:

```bash
rax serve --agent researcher.agent.json --protocol mcp
# MCP server listening on http://127.0.0.1:3001/mcp
```

Without an agent file, flags define the agent. `--provider` defaults to `test`, so set a real provider:

```bash
rax serve --name researcher --provider anthropic --with-tools --protocol mcp
```

All flags, `RA_MCP_HOST`, `RA_MCP_TOKEN` and `RA_MCP_ALLOWED_HOSTS`, and exit codes: [rax serve](/reference/cli/serve/).

### From the Cortex Lab

Build the agent in the [Cortex Lab](/features/cortex/lab-builder/), then **Export > Agent file (JSON)** downloads `<name>.agent.json`. Serve that file with the stdio command above. The file carries no secrets, so the provider key comes from the environment the host passes to `rax`.

## Connect a host

The server key (`researcher` below) can be any name. For stdio, `rax` must be on the host's `PATH` (`bun add -g @reactive-agents/cli` or `npm install -g @reactive-agents/cli`) and the agent file path must be absolute. Pass provider keys through the host's environment setting.

**Claude Code**, stdio:

```bash
claude mcp add researcher -e ANTHROPIC_API_KEY=sk-ant-... -- rax serve --agent /abs/path/researcher.agent.json --protocol mcp --transport stdio
```

**Claude Code**, HTTP (server already running):

```bash
claude mcp add --transport http researcher http://127.0.0.1:3001/mcp
```

**Cursor** (`.cursor/mcp.json`), stdio:

```json
{
  "mcpServers": {
    "researcher": {
      "command": "rax",
      "args": ["serve", "--agent", "/abs/path/researcher.agent.json", "--protocol", "mcp", "--transport", "stdio"],
      "env": { "ANTHROPIC_API_KEY": "sk-ant-..." }
    }
  }
}
```

Or HTTP: `{ "mcpServers": { "researcher": { "url": "http://127.0.0.1:3001/mcp" } } }`.

**Codex** (`~/.codex/config.toml`), stdio:

```toml
[mcp_servers.researcher]
command = "rax"
args = ["serve", "--agent", "/abs/path/researcher.agent.json", "--protocol", "mcp", "--transport", "stdio"]
env = { ANTHROPIC_API_KEY = "sk-ant-..." }
```

Host config formats change; check your host's MCP docs if a key is rejected. A server started with a token needs the `Authorization: Bearer <token>` header in the host config (see [Security](#security)).

## Serve from code

`agent.serveMCP()` starts a streamable HTTP server and returns once the port is bound:

```ts
import { ReactiveAgents } from "reactive-agents";

const agent = await ReactiveAgents.create()
  .withName("researcher")
  .withProvider("anthropic")
  .withTools({ builtins: true })
  .build();

const server = await agent.serveMCP();
console.log(server.url); // http://127.0.0.1:3001/mcp

process.on("SIGINT", async () => {
  await server.stop();
  await agent.dispose();
});
```

It returns `{ port, url, stop() }`. `port` is the bound port, the real one when you pass `port: 0`.

| Option | Default | Description |
|--------|---------|-------------|
| `port` | `3001` | Port to bind; `0` picks a free port. A2A defaults to `3000`, so both can run |
| `hostname` | `127.0.0.1` | Interface to bind. A non-loopback bind requires `token` |
| `token` | none | Static bearer token required on every request |
| `name` | `.withName()` value, else the agent id | Server name and tool title |
| `description` | `Runs the <name> agent on a task and returns its answer. ...` | Tool description the host's model reads. Say what the agent is good at |
| `toolName` | `run_agent` | Tool name |
| `path` | `/mcp` | Endpoint path; every other path gets `404` |
| `allowedHosts` | `localhost`, `127.0.0.1`, `[::1]` for a loopback bind, else the bound hostname | Host names accepted in the `Host` header. Required for a wildcard bind (`0.0.0.0`, `::`). `rax serve` reads it from `RA_MCP_ALLOWED_HOSTS` |
| `allowedOrigins` | none | Exact `Origin` values accepted from browser clients |

These options configure the streamable HTTP server. For stdio, use `rax serve --protocol mcp --transport stdio`, or connect `createAgentMcpServer` from `@reactive-agents/mcp-server` to a stdio transport yourself (see the [package README](https://www.npmjs.com/package/@reactive-agents/mcp-server)).

## What the host gets back

- A run with `success: true` returns its output as the tool result text.
- A run with `success: false` (an abstention or other decline) returns a tool error (`isError: true`) whose text is the run's `error`, else `Agent declined to complete the task: <reason>`, else the partial output. A2A callers see the same text.
- A run that throws returns a tool error with the error message. The server keeps running.
- A missing or empty `input` is an MCP `InvalidParams` error; the agent does not run.

Each call is a separate `run()`. The host's conversation does not carry over between calls unless the agent has [memory](/guides/memory/).

## Security

- **Loopback by default.** The server binds `127.0.0.1`. Binding any other interface without a token fails at start.
- **Bearer token.** With `token` (or `RA_MCP_TOKEN`), every request needs `Authorization: Bearer <token>`. The token authenticates the HTTP request only: it never reaches the agent, its tools or its trace.
- **Host and Origin checks.** A request whose `Host` header is not an allowed host name gets `403`, which blocks DNS rebinding. A request with any `Origin` header gets `403` unless the origin is in `allowedOrigins`. Desktop hosts and CLIs send no `Origin`.
- **Stateless.** There are no session IDs. The endpoint accepts `POST` only (`GET` and `DELETE` get `405`), and request bodies are capped at 1 MiB.

For a remote deployment, bind a specific address or use `allowedHosts`, set a long random token, and put the server behind a TLS proxy:

```ts
import { ReactiveAgents } from "reactive-agents";

const agent = await ReactiveAgents.create().withName("researcher").withProvider("anthropic").build();

const server = await agent.serveMCP({
  hostname: "0.0.0.0",
  allowedHosts: ["agents.example.com"],
  token: process.env.RA_MCP_TOKEN,
});
```

From the CLI, the same deployment is `RA_MCP_HOST=0.0.0.0 RA_MCP_TOKEN=... RA_MCP_ALLOWED_HOSTS=agents.example.com rax serve --agent researcher.agent.json --protocol mcp`. A wildcard `RA_MCP_HOST` without `RA_MCP_ALLOWED_HOSTS` exits with code `2`; see [rax serve](/reference/cli/serve/#mcp-over-http).

## Limits

- **No OAuth yet.** The server cannot act as an OAuth 2.1 resource server. Remote access uses a static bearer token.
- **Cancelling does not stop the run.** When the host cancels the call or drops the connection, the HTTP exchange ends, but the agent run continues in the background until it finishes. Bound long runs with the agent's own limits (iterations, timeout, budget).
- **No progress notifications.** The result arrives as one response when the run ends.
- **One tool.** The host sees `run_agent` only, not the agent's own tools.
