import { afterEach, describe, expect, test } from "bun:test";
import {
  Client,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
  StreamableHTTPClientTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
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

const MCP_V2_PROTOCOL_VERSION = "2026-07-28";

const V2_META = {
  [PROTOCOL_VERSION_META_KEY]: MCP_V2_PROTOCOL_VERSION,
  [CLIENT_INFO_META_KEY]: { name: "http-transport-test", version: "0.0.0" },
  [CLIENT_CAPABILITIES_META_KEY]: {},
};

/** A raw MCP v2 tools/list POST, with headers the test controls. */
function rawPost(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_V2_PROTOCOL_VERSION,
      "mcp-method": "tools/list",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: V2_META },
    }),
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

  // RED-ON-CUT: runTimeoutMs must reach the per-request MCP server, or a hung run never ends.
  test("runTimeoutMs bounds a run over HTTP and the card resource is readable", async () => {
    const server = await start({
      runTimeoutMs: 40,
      // "hang" never settles and ignores its signal: only the budget ends it.
      executor: (input) => (input === "hang" ? new Promise<never>(() => undefined) : Promise.resolve({ output: input, success: true })),
    });
    const client = await connectClient(server.url);
    const timedOut = (await client.callTool({ name: "run_agent", arguments: { input: "hang" } })) as CallToolResult;
    expect(timedOut.isError).toBe(true);
    expect(textOf(timedOut)).toBe("Agent run timed out");
    const card = await client.readResource({ uri: "agent://card" });
    expect(card.contents[0]?.uri).toBe("agent://card");
  });

  // RED-ON-CUT: responseFormat must reach the per-request MCP server and be checked at startup.
  test("responseFormat json works over HTTP; an invalid value is refused at startup", async () => {
    const server = await start({
      responseFormat: "json",
      executor: async () => ({ output: "hi", success: true, structured: { runId: "r9", receipt: { ok: true } } }),
    });
    const client = await connectClient(server.url);
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "x", include: ["receipt"] } })) as CallToolResult;
    expect(JSON.parse(textOf(result))).toEqual({ answer: "hi", runId: "r9", receipt: { ok: true } });
    await expect(start({ responseFormat: "yaml" as never })).rejects.toThrow(/responseFormat/);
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
    // RED-ON-CUT: the 403 body must not reflect the attacker-supplied header value.
    test("a foreign Host header gets 403 without echoing it", async () => {
      const server = await start();
      const res = await rawPost(server.url, { host: "evil-probe.example" });
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toContain("Invalid Host header");
      expect(body).not.toContain("evil-probe");
    });

    test("a foreign Origin header gets 403 without echoing it", async () => {
      const server = await start();
      const res = await rawPost(server.url, { origin: "https://evil-probe.example" });
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toContain("Invalid Origin header");
      expect(body).not.toContain("evil-probe");
    });

    // RED-ON-CUT: un-normalized entries ("LOCALHOST", bare "::1") never match a parsed Host header.
    test("allowedHosts entries are normalized: case and bare IPv6", async () => {
      const server = await start({ allowedHosts: ["LocalHost", " ::1 "] });
      expect((await rawPost(server.url, { host: `localhost:${server.port}` })).status).toBe(200);
      expect((await rawPost(server.url, { host: "[::1]:1234" })).status).toBe(200);
      expect((await rawPost(server.url, { host: `127.0.0.1:${server.port}` })).status).toBe(403);
    });

    test("an allowedHosts entry with a port, or empty, is refused at startup", async () => {
      for (const allowedHosts of [["example.com:8080"], ["[::1]:80"], [""]]) {
        const refused = await start({ allowedHosts }).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(refused).toMatchObject({ _tag: "McpServerConfigError" });
      }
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

  describe("bounded work", () => {
    const toolCall = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "run_agent", arguments: { input: `t${id}` } },
    });
    const post = (url: string, body: unknown): Promise<Response> =>
      fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify(body),
      });

    // RED-ON-CUT: without the batch check one POST starts up to maxConcurrentRuns runs (100 before the cap).
    test("a batch with 100 tools/call is rejected before any run starts", async () => {
      let runs = 0;
      const server = await start({
        executor: async (input) => {
          runs++;
          return { output: input, success: true };
        },
      });
      const res = await post(server.url, Array.from({ length: 100 }, (_, i) => toolCall(i + 1)));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: -32600 } });
      expect(runs).toBe(0);
      // Two calls are already too many; one call in a batch is still served.
      expect((await post(server.url, [toolCall(1), toolCall(2)])).status).toBe(400);
      expect(runs).toBe(0);
      const single = await post(server.url, [toolCall(7)]);
      expect(single.status).toBe(200);
      expect(runs).toBe(1);
    });

    test("an oversized body gets 413; invalid JSON gets a parse error", async () => {
      const server = await start();
      const big = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        // A stream has no Content-Length, so secureServe's header check cannot catch it.
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(" ".repeat(1024 * 1024 + 1)));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
      expect(big.status).toBe(413);
      const bad = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: "{not json",
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: { code: -32700 } });
    });

    // RED-ON-CUT: slots must be shared across requests (each request builds a fresh MCP server).
    test("maxConcurrentRuns is enforced across separate requests", async () => {
      let started!: () => void;
      const startedP = new Promise<void>((r) => (started = r));
      let finish!: () => void;
      const finishP = new Promise<void>((r) => (finish = r));
      let runs = 0;
      const server = await start({
        maxConcurrentRuns: 1,
        executor: async (input) => {
          runs++;
          started();
          await finishP;
          return { output: input, success: true };
        },
      });
      const first = post(server.url, toolCall(1));
      await startedP;
      const second = (await (await post(server.url, toolCall(2))).json()) as { result?: CallToolResult };
      expect(second.result?.isError).toBe(true);
      expect(second.result === undefined ? "" : textOf(second.result)).toMatch(/Server busy/);
      expect(runs).toBe(1);
      finish();
      expect((await first).status).toBe(200);
    });

    test("an executor throw reaches the remote caller only as 'Agent run failed'", async () => {
      const reported: unknown[] = [];
      const server = await start({
        executor: async () => {
          throw new Error("db password=hunter2 rejected");
        },
        onError: (e) => reported.push(e),
      });
      const res = await post(server.url, toolCall(1));
      const text = await res.text();
      expect(text).toContain("Agent run failed");
      expect(text).not.toContain("hunter2");
      expect(reported).toHaveLength(1);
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
          arguments: { input: "slow" },
          _meta: V2_META,
        },
      }),
    }).catch(() => undefined);
    await startedP;
    controller.abort();
    await call;
    await abortedP;
  });
});
