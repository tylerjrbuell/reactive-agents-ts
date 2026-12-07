// Tools network egress honours HTTPS_PROXY / HTTP_PROXY / NO_PROXY (GitHub #304).
// MCP transport: a fake proxy on 127.0.0.1 records what reaches it (target is a TEST-NET IP literal, so no DNS).
// Skill fetches (fixed hostnames): a global-fetch stub records the per-request `proxy` option Bun fetch receives.
// No live network, no keys.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect } from "effect";
import { guardedAuthFetchFor } from "../src/mcp/auth/guarded-fetch.js";
import { DockerHubHttp, DockerHubHttpLive } from "../src/mcp/registry/docker-hub.js";
import { clearPriceCache, cryptoPriceHandler, setRetryBaseMs } from "../src/skills/crypto-price.js";
import { makeWebSearchHandler } from "../src/skills/web-search.js";

const VARS = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"] as const;
const saved: Record<string, string | undefined> = {};
const TARGET = "203.0.113.7";

/** Fake proxy: records the first request line of each connection, answers 502. */
const startProxy = async (): Promise<{ port: number; lines: string[]; close: () => void }> => {
  const lines: string[] = [];
  const server = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      lines.push(chunk.toString("latin1").split("\r\n")[0] ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    socket.on("error", () => {});
  });
  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
  return { port, lines, close: () => server.close() };
};

type Seen = { url: string; proxy: unknown };

/** Replace the global fetch with a recorder that answers 200 `{}`; no network. */
const stubGlobalFetch = (): { seen: Seen[]; restore: () => void } => {
  const original = globalThis.fetch;
  const seen: Seen[] = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const url = typeof input === "string" ? input : "url" in input ? input.url : input.href;
      seen.push({ url, proxy: (init as { proxy?: unknown } | undefined)?.proxy });
      return new Response("{}", { status: 200 });
    },
    { preconnect: original.preconnect },
  );
  return { seen, restore: () => { globalThis.fetch = original; } };
};

let proxy: Awaited<ReturnType<typeof startProxy>>;

beforeEach(async () => {
  for (const v of VARS) {
    saved[v] = process.env[v];
    delete process.env[v];
  }
  proxy = await startProxy();
  clearPriceCache();
  setRetryBaseMs(0);
});

afterEach(() => {
  proxy.close();
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

const useProxy = () => {
  process.env.HTTP_PROXY = `http://user:secret@127.0.0.1:${proxy.port}`;
  process.env.HTTPS_PROXY = `http://user:secret@127.0.0.1:${proxy.port}`;
};

describe("MCP transport fetch", () => {
  it("is undefined with no proxy variable and no provider (SDK keeps global fetch)", () => {
    expect(guardedAuthFetchFor(`http://${TARGET}/mcp`, undefined)).toBeUndefined();
  });

  it("routes an http endpoint through HTTP_PROXY (absolute-URI request line)", async () => {
    useProxy();
    const f = guardedAuthFetchFor(`http://${TARGET}/mcp`, undefined);
    expect(f).toBeDefined();
    await f!(`http://${TARGET}/mcp`, { method: "POST", body: "{}" }).catch(() => undefined);
    expect(proxy.lines[0]).toMatch(new RegExp(`^POST http://${TARGET.replace(/\./g, "\\.")}(:80)?/mcp HTTP/1\\.1$`));
  });

  it("routes an https endpoint through a CONNECT tunnel", async () => {
    useProxy();
    const f = guardedAuthFetchFor(`https://${TARGET}/mcp`, undefined);
    await f!(`https://${TARGET}/mcp`, { method: "POST", body: "{}" }).catch(() => undefined);
    expect(proxy.lines[0]).toBe(`CONNECT ${TARGET}:443 HTTP/1.1`);
  });

  it("a StreamableHTTP transport built with it reaches the proxy", async () => {
    useProxy();
    const t = new StreamableHTTPClientTransport(new URL(`http://${TARGET}/mcp`), {
      fetch: guardedAuthFetchFor(`http://${TARGET}/mcp`, undefined),
    });
    await t.send({ jsonrpc: "2.0", id: 1, method: "ping" }).catch(() => undefined);
    expect(proxy.lines[0]).toMatch(new RegExp(`^POST http://${TARGET.replace(/\./g, "\\.")}(:80)?/mcp HTTP/1\\.1$`));
  });

  it("NO_PROXY bypasses the proxy", async () => {
    useProxy();
    process.env.NO_PROXY = TARGET;
    const f = guardedAuthFetchFor(`http://${TARGET}/mcp`, undefined);
    expect(f).toBeDefined();
    const direct = stubGlobalFetch();
    try {
      await f!(`http://${TARGET}/mcp`);
      expect(direct.seen).toEqual([{ url: `http://${TARGET}/mcp`, proxy: undefined }]);
    } finally {
      direct.restore();
    }
    expect(proxy.lines).toEqual([]);
  });

  it("never puts proxy credentials in the request line", async () => {
    useProxy();
    const f = guardedAuthFetchFor(`http://${TARGET}/mcp`, undefined);
    await f!(`http://${TARGET}/mcp`).catch(() => undefined);
    expect(proxy.lines.join("\n")).not.toContain("secret");
  });
});

describe("tool skill fetches", () => {
  const proxyHost = () => `127.0.0.1:${proxy.port}`;
  const viaProxy = (seen: Seen[], url: string) =>
    seen.some((s) => s.url.startsWith(url) && typeof s.proxy === "string" && new URL(s.proxy).host === proxyHost());

  it("Tavily search goes through the proxy", async () => {
    useProxy();
    const stub = stubGlobalFetch();
    try {
      const handler = makeWebSearchHandler({ apiKeys: { tavily: "tvly-test" }, providers: ["tavily"] });
      await Effect.runPromise(Effect.either(handler({ query: "hello" })));
      expect(viaProxy(stub.seen, "https://api.tavily.com/search")).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it("crypto-price (CoinGecko) goes through the proxy", async () => {
    useProxy();
    const stub = stubGlobalFetch();
    try {
      await Effect.runPromise(Effect.either(cryptoPriceHandler({ coins: ["BTC"] })));
      expect(viaProxy(stub.seen, "https://api.coingecko.com/")).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it("Docker Hub registry fetch goes through the proxy", async () => {
    useProxy();
    const stub = stubGlobalFetch();
    try {
      await Effect.runPromise(
        Effect.either(
          Effect.flatMap(DockerHubHttp, (h) => h.fetchRepository("github")).pipe(Effect.provide(DockerHubHttpLive)),
        ),
      );
      expect(viaProxy(stub.seen, "https://hub.docker.com/")).toBe(true);
    } finally {
      stub.restore();
    }
  });

  it("NO_PROXY keeps a skill fetch direct", async () => {
    useProxy();
    process.env.NO_PROXY = "api.tavily.com";
    const stub = stubGlobalFetch();
    try {
      const handler = makeWebSearchHandler({ apiKeys: { tavily: "tvly-test" }, providers: ["tavily"] });
      await Effect.runPromise(Effect.either(handler({ query: "hello" })));
      expect(stub.seen.find((s) => s.url.startsWith("https://api.tavily.com/search"))?.proxy).toBeUndefined();
      expect(stub.seen.length).toBeGreaterThan(0);
    } finally {
      stub.restore();
    }
  });

  it("unset env: the global fetch is called with no proxy option", async () => {
    const stub = stubGlobalFetch();
    try {
      const handler = makeWebSearchHandler({ apiKeys: { tavily: "tvly-test" }, providers: ["tavily"] });
      await Effect.runPromise(Effect.either(handler({ query: "hello" })));
      expect(stub.seen.length).toBeGreaterThan(0);
      expect(stub.seen.every((s) => s.proxy === undefined)).toBe(true);
    } finally {
      stub.restore();
    }
  });
});
