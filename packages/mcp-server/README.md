# @reactive-agents/mcp-server

> Expose a Reactive Agents agent as an MCP server, so Claude Desktop, Cursor, Codex and any other MCP host can call it as one tool.

[![npm](https://img.shields.io/npm/v/@reactive-agents/mcp-server?color=CB3837&logo=npm)](https://www.npmjs.com/package/@reactive-agents/mcp-server)
[![docs](https://img.shields.io/badge/docs-reactiveagents.dev-7C3AED)](https://docs.reactiveagents.dev/guides/tools/mcp-tools/)

> **Stability:** experimental. New package; option names and the HTTP defaults can change between minors, and OAuth resource-server mode is not built yet.

The agent arrives as an injected executor function, so this package depends on neither the runtime nor the reasoning layer. The host sees one tool, `run_agent`, with a single `input` string argument.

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

For stdio, connect the transport yourself:

```ts
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAgentMcpServer } from "@reactive-agents/mcp-server";

const handle = createAgentMcpServer({ name: "researcher", description: "Researches a topic", executor });
await handle.connect(new StdioServerTransport());
```

## API

| Export | Use it when |
|---|---|
| `createAgentMcpServer(options)` | You want the MCP server on any transport (stdio, in-memory, your own HTTP). Returns `{ server, connect, close }`. |
| `serveAgentMcpHttp(options)` | You want streamable HTTP on a port. Returns `{ port, url, stop }`. |
| `AgentExecutor` | The function you supply: `(input, { signal }) => Promise<{ output, success }>`. `success: false` and thrown errors reach the host as `isError: true`; the server keeps running. |
| `McpServerConfigError` | Tagged error (`_tag`) for a configuration the server refuses to start with. |

HTTP security defaults:

- Binds `127.0.0.1`. A non-loopback bind without `token` is refused. With `token`, every request needs `Authorization: Bearer <token>`.
- DNS-rebinding protection: the `Host` header must name an allowed hostname (`allowedHosts`, default the loopback names or the bound hostname), and any request carrying an `Origin` header gets 403 unless the origin is in `allowedOrigins`. Desktop hosts and CLIs send no `Origin` and are allowed.
- Stateless: no session IDs. POST only; GET and DELETE get 405. Request bodies are capped at 1 MiB.
- The executor receives only the input and an abort signal, never the bearer token. Dropping the HTTP request aborts the signal.

## Limitations

- No OAuth 2.1 resource-server mode yet; remote deployments use a static bearer token behind a TLS proxy.
- Results return as one JSON response; there are no progress notifications while the agent runs.

## Documentation

- [MCP tools guide](https://docs.reactiveagents.dev/guides/tools/mcp-tools/)
- [Model Context Protocol specification](https://modelcontextprotocol.io/specification)

## Runtime

Bun >= 1.1.0 (recommended) or Node.js 22.5+.

## License

MIT. See [LICENSE](https://github.com/tylerjrbuell/reactive-agents-ts/blob/main/LICENSE).
