---
"@reactive-agents/mcp-server": minor
"@reactive-agents/docs-mcp": minor
"@reactive-agents/tools": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Migrate the MCP server, docs-mcp server, and MCP client from legacy `@modelcontextprotocol/sdk` v1.x to MCP v2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/client` v2.4.x, 2026-07-28 spec):

- **`@reactive-agents/mcp-server`**: Serves stateless MCP v2 (`2026-07-28`) via `createMcpHandler` with `server/discover`, configurable `cacheHints` (`ttlMs` / `cacheScope`), `Mcp-Method` / `Mcp-Name` routing header validation, and optional `legacy: "reject"` strict mode (while continuing to serve stateless `2025-*` clients by default). Adds `serveAgentMcpStdio()` for dual-era stdio serving.
- **`@reactive-agents/docs-mcp`**: Serves bundled offline docs over MCP v2 (`serveStdio`) with public cache hints on `server/discover`, `tools/list`, and resource endpoints.
- **`@reactive-agents/tools`**: Migrates the MCP client and OAuth providers to `@modelcontextprotocol/client` v2.4.x with automatic `server/discover` negotiation + legacy `initialize` fallback on `streamable-http`, `Mcp-Method` / `Mcp-Name` headers, RFC 9207 `iss` forwarding on `finishAuth`/`auth()`, SEP-2352 `discoveryState` callback binding, and `SdkHttpError` status classification.
- **Scope**: only the MCP half of GH #328 is in this release; the A2A v1 half is deferred to the next arc (Arc 3, #368, which the unified program sequences behind C5).
- **`@reactive-agents/runtime`**: Delegates `agent.serveMCP({ transport: "stdio" })` to `@reactive-agents/mcp-server`'s `serveAgentMcpStdio()` and removes the direct `@modelcontextprotocol/sdk` dependency.
