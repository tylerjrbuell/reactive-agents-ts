---
title: Serve an agent over MCP
description: >-
  Put a Reactive Agents agent inside Claude Code, Cursor or Codex: agent.serveMCP() and rax serve --protocol mcp
  expose it as one run_agent tool over streamable HTTP or stdio, with loopback, Origin, bearer-token and OAuth 2.1
  resource-server protection.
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
| `agent.serveMCP()` | streamable HTTP | You build the agent in code, or need the host and origin allowlists or [OAuth](#oauth-21-resource-server) |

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
| `hostname` | `127.0.0.1` | Interface to bind. A non-loopback bind requires `token` or `oauth` |
| `token` | none | Static bearer token required on every request. Exclusive with `oauth` |
| `oauth` | none | OAuth 2.1 resource-server mode: accept access tokens from your authorization server. Exclusive with `token`. See [OAuth 2.1 resource server](#oauth-21-resource-server) |
| `name` | `.withName()` value, else the agent id | Server name and tool title |
| `description` | `Runs the <name> agent on a task and returns its answer. ...` | Tool description the host's model reads. Say what the agent is good at |
| `toolName` | `run_agent` | Tool name |
| `path` | `/mcp` | Endpoint path; every other path gets `404` |
| `allowedHosts` | `localhost`, `127.0.0.1`, `[::1]` for a loopback bind, else the bound hostname | Host names accepted in the `Host` header. Required for a wildcard bind (`0.0.0.0`, `::`). `rax serve` reads it from `RA_MCP_ALLOWED_HOSTS` |
| `allowedOrigins` | none | Exact `Origin` values accepted from browser clients |

These options configure the streamable HTTP server. For stdio, call `agent.serveMCP({ transport: "stdio" })` (options: `name`, `description`, `toolName`, and optional `stdin`/`stdout` streams; it returns `{ stop() }`), or use `rax serve --protocol mcp --transport stdio`. Over stdio, stdout carries the protocol, so keep your own logging on stderr.

## What the host gets back

- A run with `success: true` returns its output as the tool result text.
- A run with `success: false` (an abstention or other decline) returns a tool error (`isError: true`) whose text is the run's `error`, else `Agent declined to complete the task: <reason>`, else the partial output. A2A callers see the same text.
- A run that throws returns a tool error with the error message. The server keeps running.
- A missing or empty `input` is an MCP `InvalidParams` error; the agent does not run.

Each call is a separate `run()`. The host's conversation does not carry over between calls unless the agent has [memory](/guides/memory/).

## Security

- **Loopback by default.** The server binds `127.0.0.1`. Binding any other interface without `token` or `oauth` fails at start.
- **Bearer token.** With `token` (or `RA_MCP_TOKEN`), every request needs `Authorization: Bearer <token>`. The token authenticates the HTTP request only: it never reaches the agent, its tools or its trace.
- **Host and Origin checks.** A request whose `Host` header is not an allowed host name gets `403`, which blocks DNS rebinding. A request with any `Origin` header gets `403` unless the origin is in `allowedOrigins`. Desktop hosts and CLIs send no `Origin`.
- **Stateless.** There are no session IDs. The endpoint accepts `POST` only (`GET` and `DELETE` get `405`), and request bodies are capped at 1 MiB.

For a remote deployment, bind a specific address or use `allowedHosts`, set a long random token (or use [OAuth](#oauth-21-resource-server)), and put the server behind a TLS proxy:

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

## OAuth 2.1 resource server

Instead of one shared token, the server can accept access tokens issued by your own OAuth 2.1 authorization server, following the MCP authorization spec. Pass `oauth` to `agent.serveMCP()`, or to `serveAgentMcpHttp()` from `@reactive-agents/mcp-server`. The server only checks tokens: it never issues them or registers clients.

OAuth is available from code only. `rax serve` has no OAuth flags, and stdio has no OAuth: the MCP spec defines authorization for HTTP transports, and a stdio server takes its credentials from the environment the host passes it.

### Set up the authorization server

1. Register an API or resource whose identifier (often called the audience) is the public URL of the MCP endpoint, for example `https://agents.example.com/mcp`. Tokens must carry exactly this value in `aud`.
2. Define the scope callers need, for example `agents:run`.
3. Note the issuer URL (the token's `iss`, including any trailing slash) and the JWKS URL.

### Serve with OAuth

```ts
import { ReactiveAgents } from "reactive-agents";

const agent = await ReactiveAgents.create().withName("researcher").withProvider("anthropic").build();

const server = await agent.serveMCP({
  hostname: "0.0.0.0",
  allowedHosts: ["agents.example.com"],
  oauth: {
    resource: "https://agents.example.com/mcp",
    authorizationServers: ["https://auth.example.com/"],
    jwksUri: "https://auth.example.com/.well-known/jwks.json",
    requiredScopes: ["agents:run"],
  },
});
```

`oauth` satisfies the non-loopback rule, so this binds every interface without a static token. Put it behind a TLS proxy that forwards both `/mcp` and `/.well-known/oauth-protected-resource*` to the server.

| Option | Default | Description |
|--------|---------|-------------|
| `resource` | required | Canonical URL of this MCP server. Tokens must carry it as their audience (RFC 8707). `https` unless the host is loopback; no `#fragment` |
| `authorizationServers` | required | Issuer URLs, listed in the metadata. A JWT's `iss` must equal one exactly. At least one; `https` unless loopback |
| `jwksUri` | none | JWKS endpoint for the built-in JWT check (signature, `iss`, `aud`, `exp`, `nbf`). `https` unless loopback |
| `verifier` | none | Custom verifier for opaque tokens, for example RFC 7662 introspection. Pass exactly one of `jwksUri` and `verifier` |
| `requiredScopes` | none | Scopes every call needs, read from the token's `scope` string or `scp` array. Advertised as `scopes_supported` and in the `401` challenge |
| `algorithms` | `["RS256", "ES256", "EdDSA"]` | Accepted JWS algorithms. `HS*` and `none` are dropped even if listed |

A `verifier` implements `verifyAccessToken(token)` and returns the MCP SDK's `AuthInfo` (`import type { McpOAuthOptions, OAuthTokenVerifier, AuthInfo } from "reactive-agents"`). Its `resource` must equal `oauth.resource` (fragment ignored) and an `expiresAt` in the past is rejected; otherwise the request gets `401`. Required scopes are still enforced.

### Discovery metadata

The server publishes RFC 9728 protected-resource metadata without authentication, at the path-suffixed URL and at the root:

- `https://agents.example.com/.well-known/oauth-protected-resource/mcp` (the suffix is the path of `resource`)
- `https://agents.example.com/.well-known/oauth-protected-resource`

The JSON lists `resource`, `authorization_servers`, `scopes_supported` (when `requiredScopes` is set) and `bearer_methods_supported: ["header"]`. MCP hosts read it from the `401` challenge to find your authorization server.

### Responses

| Request | Status | `WWW-Authenticate` |
|---------|--------|--------------------|
| No `Authorization: Bearer` header | `401` | `Bearer resource_metadata="<metadata URL>", scope="<required scopes>"` |
| Token fails verification | `401` | Same, with `error="invalid_token"` |
| Valid token without a required scope | `403` | `Bearer error="insufficient_scope", scope="...", resource_metadata="..."` |
| `access_token` in the query string, even a valid one | `400` | `Bearer error="invalid_request", resource_metadata="..."` |

`scope` in a challenge never includes `offline_access`. The `Authorization` header is the only accepted token carrier.

### Fails closed

A token fails verification when its signature, key, `iss` or `aud` does not match, when it is expired, not yet valid or has no `exp` (60 seconds of clock leeway), when its algorithm is not allowed, when the JWKS endpoint cannot be reached, or when a custom verifier throws. Error responses never echo the token or a verifier's error text.

Unsafe configuration is refused at start: `serveMCP()` rejects with `McpServerConfigError` when both `token` and `oauth` are set, a URL uses `http` on a non-loopback host, `resource` has a fragment, `authorizationServers` is empty, there is not exactly one of `jwksUri` and `verifier`, no asymmetric algorithm is left, or a required scope has invalid characters.

### The token stays at the HTTP layer

Only the allow-or-deny decision crosses into the MCP handler. The agent, its tools and its trace never see the access token or its claims, so a run cannot tell which caller sent it.

## Limits

- **Cancelling does not stop the run.** When the host cancels the call or drops the connection, the HTTP exchange ends, but the agent run continues in the background until it finishes. Bound long runs with the agent's own limits (iterations, timeout, budget).
- **No progress notifications.** The result arrives as one response when the run ends.
- **One tool.** The host sees `run_agent` only, not the agent's own tools.
