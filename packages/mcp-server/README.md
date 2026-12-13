# @reactive-agents/mcp-server

> Expose a Reactive Agents agent as an MCP server, so Claude Desktop, Cursor, Codex and any other MCP host can call it as one tool.

[![npm](https://img.shields.io/npm/v/@reactive-agents/mcp-server?color=CB3837&logo=npm)](https://www.npmjs.com/package/@reactive-agents/mcp-server)
[![docs](https://img.shields.io/badge/docs-reactiveagents.dev-7C3AED)](https://docs.reactiveagents.dev/guides/tools/mcp-tools/)

> **Stability:** experimental. New package; option names and the HTTP defaults can change between minors.

The agent arrives as an injected executor function, so this package depends on neither the runtime nor the reasoning layer. The host sees one tool, `run_agent`, with a single `input` string argument. Its description ends with the run limits (input length, `maxConcurrentRuns`, `runTimeoutMs`). Each run is bounded by `runTimeoutMs` (default 5 minutes); a run past it gets an `Agent run timed out` tool error. The server also serves an `agent://card` resource (the `card` option, or name, description, version, tool and limits). A successful run's result is minimal by default: `structuredContent` is `answer` (plus `runId` when the executor reports it) next to the unchanged text. The caller asks for more per call with the optional `include` argument, an array of `receipt`, `tool_calls`, `sources`, `unknowns` and `extra` (the executor's `extra` record of further JSON fields; named fields win over `extra`). Only fields the executor reported appear. The optional `format` argument (`"text"` or `"json"`) overrides the server's `responseFormat` (default `"text"`) for that call: `"json"` makes the text block the JSON of `structuredContent`, so a host that reads only text can pipe it to `jq`. A bad `include` or `format` is an `InvalidParams` error. Error results stay plain text.

## Steering a live run (opt-in)

Pass `steer` to also list a second tool, `steer_run` with `{ runId, text }`. It calls your function and returns its receipt as `structuredContent`: `{ accepted: true, id }` or `{ accepted: false, reason }`. A refused message (for example `queue-full`, `too-long`, `empty`, `no-live-run`) is a normal result, not a tool error; the runtime owns the reasons and the length cap. A throw gives the generic "Steering failed" tool error and the detail goes to `onError`. Bad arguments are `InvalidParams`. Without `steer`, `listTools` is exactly `run_agent`.

```ts
createAgentMcpServer({ name, description, executor, steer: (runId, text) => agent.steer(runId, text) });
```

The text becomes a user message the run acts on at its next iteration boundary, and the transport's authentication (bearer or OAuth on HTTP, process trust on stdio) is the only gate. Enable it only where every authenticated caller may direct the agent. Steer calls take no run slot.

Limit today: `run_agent` blocks until the run ends, and the run's id is reported only in its final `structuredContent.runId`. A caller cannot yet learn the id of a live run, so `steer_run` is useful to a host that already knows it (same process, or an id the host chose). Closing that needs the executor to accept a caller-supplied run id or report the id early.

## Install

```bash
bun add @reactive-agents/mcp-server
# or: npm install @reactive-agents/mcp-server
```

## Usage

```ts
import { ReactiveAgents } from "reactive-agents";
import { serveAgentMcpHttp } from "@reactive-agents/mcp-server";

const agent = await ReactiveAgents.create().withName("researcher").withProvider("anthropic").build();

const server = await serveAgentMcpHttp({
  name: "researcher",
  description: "Researches a topic and returns a short cited summary",
  executor: async (input) => {
    const result = await agent.run(input);
    return { output: result.output, success: result.success };
  },
});

console.log(server.url); // http://127.0.0.1:3001/mcp
// MCP host config: { "mcpServers": { "researcher": { "url": "http://127.0.0.1:3001/mcp" } } }
```

For stdio, use `serveAgentMcpStdio` (handles both MCP v2 `server/discover` and legacy `initialize`) or connect a transport yourself:

```ts
import { serveAgentMcpStdio } from "@reactive-agents/mcp-server";

const handle = serveAgentMcpStdio({ name: "researcher", description: "Researches a topic", executor });
// or connect manually:
// import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
// const server = createAgentMcpServer({ name: "researcher", description: "Researches a topic", executor });
// await server.connect(new StdioServerTransport());
```

## API

| Export | Use it when |
|---|---|
| `createAgentMcpServer(options)` | You want the MCP server on any transport (stdio, in-memory, your own HTTP). Returns `{ server, connect, close }`. |
| `serveAgentMcpHttp(options)` | You want stateless MCP v2 (`2026-07-28`) + legacy (`2025-*`) streamable HTTP on a port. Returns `{ port, url, stop }`. |
| `serveAgentMcpStdio(options)` | You want MCP v2 + legacy stdio serving from one factory. Returns `{ stop }`. |
| `AgentExecutor` | The function you supply: `(input, { signal }) => Promise<{ output, success }>`. `success: false` reaches the host as `isError: true` with your output. A thrown error reaches the host only as `isError: true` with "Agent run failed"; the error itself goes to the `onError` option (default: one line on stderr). The server keeps running. |
| `McpServerConfigError` | Tagged error (`_tag`) for a configuration the server refuses to start with. |

HTTP security defaults:

- Binds `127.0.0.1`. A non-loopback bind without `token` or `oauth` is refused. With `token`, every request needs `Authorization: Bearer <token>`.
- DNS-rebinding protection: the `Host` header must name an allowed hostname (`allowedHosts`, default the loopback names or the bound hostname), and any request carrying an `Origin` header gets 403 unless the origin is in `allowedOrigins`. Desktop hosts and CLIs send no `Origin` and are allowed.
  `allowedHosts` entries are lowercased and bare IPv6 gets brackets; an entry with a port is refused at startup. The 403 response does not repeat the rejected header.
- Stateless MCP v2 (`2026-07-28`): answers `server/discover` with `cacheHints` (`ttlMs` / `cacheScope`, customizable via `cacheHints`), validates `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` HTTP routing headers, and falls back to stateless `2025-*` serving unless `legacy: "reject"` is set. No session IDs. POST only; GET and DELETE get 405. Request bodies are capped at 1 MiB.
- Bounded work: a JSON-RPC batch with more than one `tools/call` gets 400 and starts no run. `maxConcurrentRuns` (default 4) caps agent runs in flight across all requests; a call past it gets the tool error "Server busy". A run holds its slot until the executor settles, even if the caller disconnects.
- The executor receives only the input and an abort signal, never the bearer token. Dropping the HTTP request aborts the signal.

## OAuth 2.1 resource server

Pass `oauth` (exclusive with `token`) to validate access tokens minted by your own authorization server. The server never issues tokens or registers clients.

```ts
const server = await serveAgentMcpHttp({
  name: "researcher",
  description: "Researches a topic",
  executor,
  hostname: "0.0.0.0",
  allowedHosts: ["agents.example.com"],
  oauth: {
    resource: "https://agents.example.com/mcp",
    authorizationServers: ["https://auth.example.com"],
    jwksUri: "https://auth.example.com/.well-known/jwks.json",
    requiredScopes: ["agents:run"],
  },
});
```

Put it behind a TLS proxy that forwards both `/mcp` and `/.well-known/oauth-protected-resource*` to the server.

- `resource`: canonical URI of this server; tokens must carry it as their audience (RFC 8707). `https` unless loopback, no fragment.
- `authorizationServers`: issuer(s); a JWT `iss` must match one exactly.
- `jwksUri` or `verifier`: exactly one. `jwksUri` uses the built-in JWT check; `verifier` handles opaque tokens (for example RFC 7662 introspection).
- `requiredScopes`: scopes every call needs; a missing scope gets 403 `insufficient_scope`.
- `algorithms`: accepted JWS algorithms, default `["RS256", "ES256", "EdDSA"]`; `HS*` and `none` are refused.
- `requireAccessTokenType`: with `jwksUri`, require the RFC 9068 header `typ: "at+jwt"`. Off by default because some authorization servers send `typ: "JWT"`.
- `allowTokensWithoutExpiry`: a `verifier` result must include `expiresAt`, else 401. Set this only if your verifier already rejects expired tokens.

The server publishes RFC 9728 metadata at `/.well-known/oauth-protected-resource`, accepts tokens only in the `Authorization` header, and fails closed: a missing, foreign, expired or unverifiable token gets 401 with a challenge. The token and its claims never reach the executor. Setup and IdP details: [OAuth 2.1 resource server](https://docs.reactiveagents.dev/guides/serve-over-mcp/#oauth-21-resource-server).

## Limitations

- Results return as one JSON response; there are no progress notifications while the agent runs.

## Documentation

- [MCP tools guide](https://docs.reactiveagents.dev/guides/tools/mcp-tools/)
- [Model Context Protocol specification](https://modelcontextprotocol.io/specification)

## Runtime

Bun >= 1.1.0 (recommended) or Node.js 22.5+.

## License

MIT. See [LICENSE](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/LICENSE).
