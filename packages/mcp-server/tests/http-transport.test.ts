import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { serveAgentMcpHttp, type AgentExecutor, type AgentMcpHttpServer, type ServeAgentMcpHttpOptions } from "../src/index.js";

// Real HTTP: the server binds 127.0.0.1 on port 0 and an SDK client (or raw fetch) talks to it.
const servers: AgentMcpHttpServer[] = [];
const clients: Client[] = [];

const echo: AgentExecutor = async (input) => ({ output: `echo: ${input}`, success: true });

async function start(overrides: Partial<ServeAgentMcpHttpOptions> = {}): Promise<AgentMcpHttpServer> {
  const server = await serveAgentMcpHttp({
    name: "http-agent",
    description: "Echoes the input",
    executor: echo,
    port: 0,
    ...overrides,
  });
  servers.push(server);
  return server;
}

async function connectClient(url: string, headers?: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "http-transport-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  clients.push(client);
  return client;
}

/** A raw tools/list POST, with headers the test controls. */
function rawPost(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.stop();
});

describe("serveAgentMcpHttp", () => {
  // RED-ON-CUT: the HTTP handler must hand requests to an MCP server wired to the executor.
  test("a real streamable HTTP client reaches the executor", async () => {
    const server = await start();
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/mcp`);
    const client = await connectClient(server.url);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["run_agent"]);
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "ping" } })) as CallToolResult;
    expect(textOf(result)).toBe("echo: ping");
  });

  test("a non-loopback bind without a token is refused (secureServe)", async () => {
    await expect(start({ hostname: "192.0.2.10" })).rejects.toThrow(/refusing to bind non-loopback/);
  });

  test("a wildcard bind without allowedHosts is refused", async () => {
    const refused = await start({ hostname: "0.0.0.0", token: "t" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({ _tag: "McpServerConfigError" });
    expect(String(refused)).toMatch(/allowedHosts/);
  });

  test("with a token: no Authorization gets 401, the right bearer succeeds", async () => {
    const token = "s3cret-token-value";
    const server = await start({ token });
    const denied = await rawPost(server.url, {});
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain(token);
    const wrong = await rawPost(server.url, { authorization: "Bearer nope" });
    expect(wrong.status).toBe(401);
    const client = await connectClient(server.url, { authorization: `Bearer ${token}` });
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "authed" } })) as CallToolResult;
    expect(textOf(result)).toBe("echo: authed");
  });

  describe("DNS-rebinding protection", () => {
    test("a foreign Host header gets 403", async () => {
      const server = await start();
      const res = await rawPost(server.url, { host: "evil.example" });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Invalid Host header");
    });

    test("a foreign Origin header gets 403", async () => {
      const server = await start();
      const res = await rawPost(server.url, { origin: "https://evil.example" });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("Invalid Origin header");
    });

    test("loopback Host aliases with any port are accepted", async () => {
      const server = await start();
      for (const host of [`localhost:${server.port}`, `127.0.0.1:${server.port}`, "[::1]:1234"]) {
        expect((await rawPost(server.url, { host })).status).toBe(200);
      }
    });

    test("an Origin listed in allowedOrigins is accepted", async () => {
      const server = await start({ allowedOrigins: ["http://localhost:6274"] });
      expect((await rawPost(server.url, { origin: "http://localhost:6274" })).status).toBe(200);
      expect((await rawPost(server.url, { origin: "http://localhost:6275" })).status).toBe(403);
    });

    test("a request with no Origin (non-browser client) is allowed", async () => {
      const server = await start();
      const res = await rawPost(server.url, {});
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result?: { tools?: { name: string }[] } };
      expect(body.result?.tools?.map((t) => t.name)).toEqual(["run_agent"]);
    });
  });

  test("any other path gets 404", async () => {
    const server = await start();
    const res = await rawPost(server.url.replace(/\/mcp$/, "/other"), {});
    expect(res.status).toBe(404);
  });

  test("a custom path is honored", async () => {
    const server = await start({ path: "/agents/echo" });
    expect(server.url.endsWith("/agents/echo")).toBe(true);
    expect((await rawPost(server.url, {})).status).toBe(200);
    expect((await rawPost(server.url.replace("/agents/echo", "/mcp"), {})).status).toBe(404);
  });

  test("GET gets 405 (stateless: no standalone SSE stream)", async () => {
    const server = await start();
    const res = await fetch(server.url, { headers: { accept: "text/event-stream" } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  test("dropping the HTTP request aborts the executor's signal", async () => {
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    let aborted!: () => void;
    const abortedP = new Promise<void>((r) => (aborted = r));
    const server = await start({
      executor: (_input, ctx) => {
        started();
        return new Promise((resolve) =>
          ctx.signal?.addEventListener("abort", () => {
            aborted();
            resolve({ output: "aborted", success: false });
          }),
        );
      },
    });
    const controller = new AbortController();
    const call = fetch(server.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_agent", arguments: { input: "slow" } } }),
    }).catch(() => undefined);
    await startedP;
    controller.abort();
    await call;
    await abortedP;
  });
});
