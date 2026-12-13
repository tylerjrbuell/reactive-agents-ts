// Run: bun run repo test packages/tools/tests/mcp/mcp-v2-client.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  createMcpHandler,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { makeMCPClient } from "../../src/mcp/mcp-client.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeTestServer(name: string): Server {
  const server = new Server(
    { name, version: "2.0.0" },
    {
      capabilities: { tools: {} },
      cacheHints: {
        "server/discover": { ttlMs: 60_000, cacheScope: "public" },
        "tools/list": { ttlMs: 60_000, cacheScope: "public" },
      },
    },
  );
  server.setRequestHandler("tools/list", () => ({
    tools: [
      {
        name: "greet",
        description: "Greet a caller by name.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
        },
      },
    ],
  }));
  server.setRequestHandler("tools/call", (req) => {
    const args = (req.params.arguments ?? {}) as { name?: string };
    return { content: [{ type: "text", text: `hello ${args.name ?? "world"}` }] };
  });
  return server;
}

describe("MCP v2 client (2026-07-28 + legacy fallback)", () => {
  it("negotiates MCP v2 stateless server/discover and sends Mcp-Method / Mcp-Name headers", async () => {
    const observed: Array<{ methodHeader: string | null; nameHeader: string | null; versionHeader: string | null }> = [];
    const handler = createMcpHandler(() => makeTestServer("strict-v2-server"), { legacy: "reject" });
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        observed.push({
          methodHeader: req.headers.get("mcp-method"),
          nameHeader: req.headers.get("mcp-name"),
          versionHeader: req.headers.get("mcp-protocol-version"),
        });
        return handler.fetch(req);
      },
    });
    cleanups.push(async () => {
      await handler.close();
      http.stop(true);
    });

    const endpoint = `http://127.0.0.1:${http.port}/mcp`;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeMCPClient;
        const connected = yield* client.connect({
          name: "strict-v2",
          transport: "streamable-http",
          endpoint,
        });
        const output = yield* client.callTool("strict-v2", "greet", { name: "mcp-v2" });
        yield* client.disconnect("strict-v2");
        return { connected, output };
      }),
    );

    expect(result.connected.status).toBe("connected");
    expect(result.connected.version).toBe("2.0.0");
    expect(result.connected.tools).toEqual(["greet"]);
    expect(result.output).toBe("hello mcp-v2");

    expect(observed.some((r) => r.methodHeader === "server/discover" && r.versionHeader === "2026-07-28")).toBe(true);
    expect(observed.some((r) => r.methodHeader === "tools/list" && r.versionHeader === "2026-07-28")).toBe(true);
    expect(
      observed.some(
        (r) =>
          r.methodHeader === "tools/call" &&
          r.nameHeader === "greet" &&
          r.versionHeader === "2026-07-28",
      ),
    ).toBe(true);
  }, 15_000);

  it("falls back cleanly to legacy 2025-era initialize on a v1-style stateless server", async () => {
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        const server = makeTestServer("legacy-2025-server");
        await server.connect(transport);
        return transport.handleRequest(req);
      },
    });
    cleanups.push(() => http.stop(true));

    const endpoint = `http://127.0.0.1:${http.port}/mcp`;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeMCPClient;
        const connected = yield* client.connect({
          name: "legacy-2025",
          transport: "streamable-http",
          endpoint,
        });
        const output = yield* client.callTool("legacy-2025", "greet", { name: "legacy" });
        yield* client.disconnect("legacy-2025");
        return { connected, output };
      }),
    );

    expect(result.connected.status).toBe("connected");
    expect(result.connected.tools).toEqual(["greet"]);
    expect(result.output).toBe("hello legacy");
  }, 15_000);
});
