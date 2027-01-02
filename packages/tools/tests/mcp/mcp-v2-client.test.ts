// Run: bun run repo test packages/tools/tests/mcp/mcp-v2-client.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { Effect } from "effect";
import {
  createMcpHandler,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { loadMcpClient, loadMcpStdioClient } from "../../src/mcp/load-mcp-client.js";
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

  it("lazy seam: loadMcpClient and loadMcpStdioClient resolve the SDK entrypoints on demand", async () => {
    const [clientMod, stdioMod] = await Promise.all([loadMcpClient(), loadMcpStdioClient()]);

    expect(typeof clientMod.Client).toBe("function");
    expect(typeof clientMod.StreamableHTTPClientTransport).toBe("function");
    expect(typeof clientMod.SSEClientTransport).toBe("function");
    expect(typeof clientMod.UnauthorizedError).toBe("function");
    expect(typeof clientMod.ClientCredentialsProvider).toBe("function");
    expect(typeof clientMod.PrivateKeyJwtProvider).toBe("function");
    expect(typeof clientMod.auth).toBe("function");
    expect(typeof clientMod.discoverOAuthServerInfo).toBe("function");
    expect(typeof clientMod.IssuerMismatchError).toBe("function");
    expect(typeof stdioMod.StdioClientTransport).toBe("function");
  });

  it("cold-start pin: importing @reactive-agents/tools index does not eagerly load @modelcontextprotocol/client", () => {
    const toolsIndexPath = resolve(import.meta.dir, "../../src/index.ts");
    const script = [
      `Bun.plugin({`,
      `  name: "block-mcp-client",`,
      `  setup(build) {`,
      `    build.onResolve({ filter: /^@modelcontextprotocol\\/client/ }, (args) => {`,
      `      throw new Error("eager import detected: " + args.path);`,
      `    });`,
      `  },`,
      `});`,
      `const tools = await import(${JSON.stringify(toolsIndexPath)});`,
      `if (typeof tools.createAuthProvider !== "function") throw new Error("missing createAuthProvider");`,
      `const store = tools.createMemoryTokenStore();`,
      `const cc = tools.createAuthProvider({`,
      `  name: "cc", version: "1.0.0", transport: "streamable-http",`,
      `  endpoint: "https://mcp.example.com/mcp", tools: [], status: "disconnected",`,
      `  auth: { type: "client_credentials", clientId: "cid", clientSecret: "csec", scope: "read" },`,
      `}, store);`,
      `if (!cc || cc.redirectUrl !== undefined || cc.clientMetadata.client_name !== "client-credentials-client" || cc.addClientAuthentication !== undefined) {`,
      `  throw new Error("unexpected client_credentials provider shape");`,
      `}`,
      `const pk = tools.createAuthProvider({`,
      `  name: "pk", version: "1.0.0", transport: "streamable-http",`,
      `  endpoint: "https://mcp.example.com/mcp", tools: [], status: "disconnected",`,
      `  auth: { type: "private_key_jwt", clientId: "cid", privateKey: "pem", scope: "write" },`,
      `}, store);`,
      `if (!pk || pk.redirectUrl !== undefined || pk.clientMetadata.client_name !== "private-key-jwt-client" || typeof pk.addClientAuthentication !== "function") {`,
      `  throw new Error("unexpected private_key_jwt provider shape");`,
      `}`,
      `console.log("OK");`,
    ].join("\n");

    const proc = Bun.spawnSync(["bun", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const stdout = new TextDecoder().decode(proc.stdout).trim();
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    expect(proc.exitCode, `stderr: ${stderr}`).toBe(0);
    expect(stdout).toBe("OK");
  }, 15_000);
});
