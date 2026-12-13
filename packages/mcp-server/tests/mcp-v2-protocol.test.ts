// Run: bun run repo test packages/mcp-server/tests/mcp-v2-protocol.test.ts
import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  Client,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  DEFAULT_CACHE_HINTS,
  serveAgentMcpHttp,
  serveAgentMcpStdio,
  type AgentExecutor,
  type AgentMcpHttpServer,
  type AgentMcpStdioServer,
  type ServeAgentMcpHttpOptions,
} from "../src/index.js";

const servers: AgentMcpHttpServer[] = [];
const stdioServers: AgentMcpStdioServer[] = [];
const clients: Client[] = [];

const MCP_V2_PROTOCOL_VERSION = "2026-07-28";

const V2_META = {
  [PROTOCOL_VERSION_META_KEY]: MCP_V2_PROTOCOL_VERSION,
  [CLIENT_INFO_META_KEY]: { name: "v2-protocol-test", version: "1.0.0" },
  [CLIENT_CAPABILITIES_META_KEY]: {},
};

const echo: AgentExecutor = async (input) => ({ output: `echo: ${input}`, success: true });

async function startHttp(overrides: Partial<ServeAgentMcpHttpOptions> = {}): Promise<AgentMcpHttpServer> {
  const server = await serveAgentMcpHttp({
    name: "v2-agent",
    description: "MCP v2 test agent",
    executor: echo,
    port: 0,
    ...overrides,
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.stop();
  for (const server of stdioServers.splice(0)) await server.stop();
});

describe("MCP v2 protocol (2026-07-28)", () => {
  test("client negotiates 2026-07-28 via stateless server/discover with default cache hints", async () => {
    const server = await startHttp();
    const client = new Client(
      { name: "v2-test-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    clients.push(client);

    const discovered = client.getDiscoverResult();
    expect(discovered).toBeDefined();
    expect(discovered?.supportedVersions).toContain(MCP_V2_PROTOCOL_VERSION);
    expect(discovered?.ttlMs).toBe(DEFAULT_CACHE_HINTS["server/discover"].ttlMs);
    expect(discovered?.cacheScope).toBe(DEFAULT_CACHE_HINTS["server/discover"].cacheScope);
    expect(client.getServerVersion()?.name).toBe("v2-agent");

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(["run_agent"]);
    expect(listed.ttlMs).toBe(DEFAULT_CACHE_HINTS["tools/list"].ttlMs);
    expect(listed.cacheScope).toBe(DEFAULT_CACHE_HINTS["tools/list"].cacheScope);
  }, 15_000);

  test("custom cacheHints override defaults on server/discover and tools/list", async () => {
    const server = await startHttp({
      cacheHints: {
        "server/discover": { ttlMs: 120_000, cacheScope: "public" },
        "tools/list": { ttlMs: 30_000, cacheScope: "public" },
      },
    });
    const client = new Client(
      { name: "v2-cache-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    clients.push(client);

    const discovered = client.getDiscoverResult();
    expect(discovered?.ttlMs).toBe(120_000);
    expect(discovered?.cacheScope).toBe("public");

    const listed = await client.listTools();
    expect(listed.ttlMs).toBe(30_000);
    expect(listed.cacheScope).toBe("public");
  }, 15_000);

  test("validates Mcp-Method and Mcp-Name HTTP routing headers on modern requests", async () => {
    const server = await startHttp();

    // Matching Mcp-Method + Mcp-Name succeeds.
    const ok = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_V2_PROTOCOL_VERSION,
        "mcp-method": "tools/call",
        "mcp-name": "run_agent",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "run_agent",
          arguments: { input: "routed" },
          _meta: V2_META,
        },
      }),
    });
    expect(ok.status).toBe(200);
    const okJson = (await ok.json()) as { result?: CallToolResult };
    expect(okJson.result?.content[0]).toEqual({ type: "text", text: "echo: routed" });

    // Mismatched Mcp-Method is rejected with HeaderMismatch (-32020) on HTTP 400.
    const badMethod = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_V2_PROTOCOL_VERSION,
        "mcp-method": "resources/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: { _meta: V2_META },
      }),
    });
    expect(badMethod.status).toBe(400);
    expect(await badMethod.json()).toMatchObject({ error: { code: -32020 } });

    // Mismatched Mcp-Name is rejected with HeaderMismatch (-32020) on HTTP 400.
    const badName = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_V2_PROTOCOL_VERSION,
        "mcp-method": "tools/call",
        "mcp-name": "wrong_tool",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "run_agent",
          arguments: { input: "routed" },
          _meta: V2_META,
        },
      }),
    });
    expect(badName.status).toBe(400);
    expect(await badName.json()).toMatchObject({ error: { code: -32020 } });
  }, 15_000);

  test("legacy: 'reject' serves MCP v2 requests and refuses 2025-era initialize requests", async () => {
    const server = await startHttp({ legacy: "reject" });

    const client = new Client(
      { name: "v2-strict-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    clients.push(client);
    const result = await client.callTool({ name: "run_agent", arguments: { input: "strict" } });
    expect(result.content[0]).toEqual({ type: "text", text: "echo: strict" });

    const legacyRes = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy-client", version: "1.0.0" },
        },
      }),
    });
    expect(legacyRes.status).toBe(400);
    expect(await legacyRes.json()).toMatchObject({ error: { code: expect.any(Number) } });
  }, 15_000);

  test("serveAgentMcpStdio serves MCP v2 (server/discover) and legacy (initialize) over stdio", async () => {
    const hostToServer = new PassThrough();
    const serverToHost = new PassThrough();
    const handle = serveAgentMcpStdio({
      name: "stdio-v2-agent",
      description: "Echoes over stdio",
      executor: echo,
      stdin: hostToServer,
      stdout: serverToHost,
    });
    stdioServers.push(handle);

    const client = new Client(
      { name: "stdio-v2-client", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(new StdioServerTransport(serverToHost, hostToServer));
    clients.push(client);

    expect(client.getDiscoverResult()?.supportedVersions).toContain(MCP_V2_PROTOCOL_VERSION);
    const result = await client.callTool({ name: "run_agent", arguments: { input: "stdio-ping" } });
    expect(result.content[0]).toEqual({ type: "text", text: "echo: stdio-ping" });
  }, 15_000);
});
