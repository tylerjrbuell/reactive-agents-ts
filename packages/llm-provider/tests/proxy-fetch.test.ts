// Provider HTTP honours HTTPS_PROXY / HTTP_PROXY / NO_PROXY (GitHub #304).
// A fake proxy on 127.0.0.1 records what reaches it; no network, no keys.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isNoProxyMatch,
  makeNodeProxyFetch,
  ollamaSdkFetch,
  providerFetch,
  proxyFetch,
  resolveProxyFor,
} from "../src/providers/proxy-fetch.js";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders };

const listen = (server: net.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

describe("resolveProxyFor / isNoProxyMatch", () => {
  const url = (s: string) => new URL(s);

  it("returns undefined with no proxy variable (unset env is a pass-through)", () => {
    expect(resolveProxyFor(url("https://api.anthropic.com/v1"), {})).toBeUndefined();
    expect(proxyFetch({})).toBeUndefined();
  });

  it("https targets use HTTPS_PROXY, falling back to HTTP_PROXY; lower case wins", () => {
    expect(resolveProxyFor(url("https://a.com"), { HTTPS_PROXY: "http://p1:3128" })?.host).toBe("p1:3128");
    expect(resolveProxyFor(url("https://a.com"), { HTTP_PROXY: "http://p2:3128" })?.host).toBe("p2:3128");
    expect(
      resolveProxyFor(url("https://a.com"), { HTTPS_PROXY: "http://up:1", https_proxy: "http://low:2" })?.host,
    ).toBe("low:2");
  });

  it("http targets use only HTTP_PROXY", () => {
    expect(resolveProxyFor(url("http://a.com"), { HTTPS_PROXY: "http://p1:3128" })).toBeUndefined();
    expect(resolveProxyFor(url("http://a.com"), { http_proxy: "p3:8080" })?.host).toBe("p3:8080");
  });

  it("NO_PROXY: host, domain suffix, wildcard suffix, host:port, *", () => {
    const t = url("https://api.openai.com/v1");
    expect(isNoProxyMatch(t, undefined)).toBe(false);
    expect(isNoProxyMatch(t, "api.openai.com")).toBe(true);
    expect(isNoProxyMatch(t, "openai.com")).toBe(true);
    expect(isNoProxyMatch(t, ".openai.com")).toBe(true);
    expect(isNoProxyMatch(t, "*.openai.com")).toBe(true);
    expect(isNoProxyMatch(t, "notopenai.com")).toBe(false);
    expect(isNoProxyMatch(t, "api.openai.com:443")).toBe(true);
    expect(isNoProxyMatch(t, "api.openai.com:8443")).toBe(false);
    expect(isNoProxyMatch(t, "localhost, other.com ,*")).toBe(true);
    expect(isNoProxyMatch(url("http://localhost:11434"), "localhost")).toBe(true);
  });

  it("NO_PROXY match yields a direct connection", () => {
    const env = { HTTPS_PROXY: "http://p:1", NO_PROXY: "internal.example" };
    expect(resolveProxyFor(url("https://llm.internal.example"), env)).toBeUndefined();
    expect(resolveProxyFor(url("https://api.anthropic.com"), env)).toBeDefined();
  });
});

describe("node proxy fetch against a fake proxy", () => {
  const seen: Seen[] = [];
  const connects: Array<{ authority: string; headers: http.IncomingHttpHeaders }> = [];
  let proxy: http.Server;
  let proxyPort = 0;
  let origin: http.Server;
  let originPort = 0;

  beforeAll(async () => {
    origin = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ via: "origin", path: req.url, body: "" }));
    });
    originPort = await listen(origin);

    // Forward proxy for http targets, CONNECT tunnel for https targets.
    proxy = http.createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      const target = new URL(req.url ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const up = http.request(
          { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: req.method },
          (ur) => {
            res.writeHead(ur.statusCode ?? 502, ur.headers);
            ur.pipe(res);
          },
        );
        up.end(Buffer.concat(chunks));
      });
    });
    proxy.on("connect", (req, clientSocket) => {
      const authority = req.url ?? "";
      connects.push({ authority, headers: req.headers });
      const [host, port] = authority.split(":");
      // Any non-loopback authority is a provider vendor host: refuse like an allow-list proxy.
      if (host !== "127.0.0.1" && host !== "localhost") {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = net.connect(Number(port), "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
    });
    proxyPort = await listen(proxy);

  });

  afterAll(() => {
    proxy.close();
    origin.close();
  });

  const env = () => ({ HTTP_PROXY: `http://user:s3cret@127.0.0.1:${proxyPort}`, HTTPS_PROXY: `http://user:s3cret@127.0.0.1:${proxyPort}` });

  it("forwards an http request to the proxy as an absolute URI with credentials", async () => {
    seen.length = 0;
    const f = makeNodeProxyFetch({ env: env() });
    const res = await f(`http://127.0.0.1:${originPort}/v1/x?q=1`, { method: "POST", body: "hello" });
    expect(((await res.json()) as { via: string }).via).toBe("origin");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`http://127.0.0.1:${originPort}/v1/x?q=1`);
    expect(seen[0]!.headers["proxy-authorization"]).toBe(`Basic ${Buffer.from("user:s3cret").toString("base64")}`);
  });

  it("NO_PROXY bypasses the proxy entirely", async () => {
    seen.length = 0;
    const f = makeNodeProxyFetch({ env: { ...env(), NO_PROXY: "127.0.0.1" } });
    const res = await f(`http://127.0.0.1:${originPort}/direct`);
    expect(((await res.json()) as { path: string }).path).toBe("/direct");
    expect(seen).toHaveLength(0);
  });

  it("a proxy that refuses CONNECT rejects, and the error never leaks credentials", async () => {
    connects.length = 0;
    const f = makeNodeProxyFetch({ env: env() });
    const err = await f("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
    expect(connects[0]!.authority).toBe("api.anthropic.com:443");
    expect(JSON.stringify([String(err), (err as Error).cause && String((err as Error).cause)])).not.toContain("s3cret");
  });

  it("an unreachable proxy rejects instead of going direct", async () => {
    const f = makeNodeProxyFetch({ env: { HTTPS_PROXY: "http://127.0.0.1:1" } });
    await expect(f("https://api.openai.com/v1/models")).rejects.toBeInstanceOf(TypeError);
  });

  it("many sequential requests on one signal leave no abort listeners behind", async () => {
    const ac = new AbortController();
    const f = makeNodeProxyFetch({ env: env() });
    const baseline = getEventListeners(ac.signal, "abort").length;
    for (let i = 0; i < 10; i++) {
      const res = await f(`http://127.0.0.1:${originPort}/n${i}`, { signal: ac.signal });
      await res.text();
      // refused tunnel: exercises the CONNECT handshake listener too
      await f("https://api.anthropic.com/v1/x", { signal: ac.signal }).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(getEventListeners(ac.signal, "abort").length).toBe(baseline);
  });

  it("an https:// proxy URL fails with a message naming the variable and the http-only limit, without credentials", async () => {
    const f = makeNodeProxyFetch({ env: { HTTPS_PROXY: "https://u:s3cret@127.0.0.1:9" } });
    const err = await f("https://api.openai.com/v1/models").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
    const msg = (err as Error).message;
    expect(msg).toContain("HTTPS_PROXY");
    expect(msg).toContain("only http:// proxy URLs are supported");
    expect(msg).not.toContain("s3cret");
  });

  it("ollamaSdkFetch: undefined with neither proxy nor signal; carries the signal otherwise", async () => {
    expect(ollamaSdkFetch(undefined)).toBeUndefined();
    const real = globalThis.fetch;
    let seenSignal: AbortSignal | null | undefined;
    globalThis.fetch = Object.assign(
      async (_i: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        seenSignal = init?.signal;
        return new Response("ok");
      },
      { preconnect: real.preconnect },
    );
    try {
      const ctrl = new AbortController();
      const f = ollamaSdkFetch(ctrl.signal);
      await f!("http://x.test/api/chat");
      expect(seenSignal).toBe(ctrl.signal);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("providerFetch is the global fetch when no proxy variable is set", async () => {
    const saved = { a: process.env.HTTPS_PROXY, b: process.env.HTTP_PROXY, c: process.env.https_proxy, d: process.env.http_proxy };
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) delete process.env[k];
    const real = globalThis.fetch;
    let called = "";
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        called = String(input);
        return new Response("ok");
      },
      { preconnect: real.preconnect },
    );
    try {
      await providerFetch("https://example.test/x");
      expect(called).toBe("https://example.test/x");
    } finally {
      globalThis.fetch = real;
      if (saved.a !== undefined) process.env.HTTPS_PROXY = saved.a;
      if (saved.b !== undefined) process.env.HTTP_PROXY = saved.b;
      if (saved.c !== undefined) process.env.https_proxy = saved.c;
      if (saved.d !== undefined) process.env.http_proxy = saved.d;
    }
  });

  it("proxyFetch() (the runtime-selected fetch) reaches the proxy for an http target", async () => {
    seen.length = 0;
    const f = proxyFetch(env());
    expect(f).toBeDefined();
    const res = await f!(`http://127.0.0.1:${originPort}/via-runtime`);
    expect(((await res.json()) as { path: string }).path).toBe("/via-runtime");
    expect(seen.map((s) => s.url)).toEqual([`http://127.0.0.1:${originPort}/via-runtime`]);
  });
});

// The https leg (CONNECT, then TLS over the tunnel) is the code Node runs in
// production; Bun's node:https is fetch-based and cannot host it. So bundle the
// helper and run the tunnel end to end in a real `node` subprocess. Skips when
// node or openssl is missing.
const has = (cmd: string): boolean => {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!has("node") || !has("openssl"))("node proxy fetch: https tunnel in a real node process", () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-fetch-node-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("CONNECTs through the proxy and completes TLS end to end", () => {
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"),
        "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
      { stdio: "ignore" },
    );
    execFileSync(
      process.execPath,
      ["build", join(import.meta.dir, "../src/providers/proxy-fetch.ts"), "--target=node", "--outfile", join(dir, "pf.mjs")],
      { stdio: "ignore" },
    );
    const script = `
import http from "node:http"; import https from "node:https"; import net from "node:net"; import fs from "node:fs";
import { makeNodeProxyFetch } from "./pf.mjs";
const ca = fs.readFileSync("c.pem", "utf8");
const origin = https.createServer({ key: fs.readFileSync("k.pem"), cert: ca }, (req, res) => {
  const c = []; req.on("data", (d) => c.push(d));
  req.on("end", () => res.end(JSON.stringify({ via: "tls-origin", echo: Buffer.concat(c).toString() })));
}).listen(0, "127.0.0.1");
const connects = [];
const proxy = http.createServer().on("connect", (req, sock) => {
  connects.push({ authority: req.url, auth: req.headers["proxy-authorization"] });
  const [, port] = req.url.split(":");
  const up = net.connect(Number(port), "127.0.0.1", () => { sock.write("HTTP/1.1 200 OK\\r\\n\\r\\n"); up.pipe(sock); sock.pipe(up); });
}).listen(0, "127.0.0.1");
await new Promise((r) => setTimeout(r, 100));
const op = origin.address().port, pp = proxy.address().port;
const f = makeNodeProxyFetch({ env: { HTTPS_PROXY: "http://u:p@127.0.0.1:" + pp }, tlsOptions: { ca } });
const res = await f("https://localhost:" + op + "/v1", { method: "POST", body: "ping" });
console.log(JSON.stringify({ body: await res.json(), connects, op }));
process.exit(0);
`;
    const out = execFileSync("node", ["--input-type=module", "-e", script], { cwd: dir, encoding: "utf8", timeout: 20000 });
    const r = JSON.parse(out.trim().split("\n").pop() ?? "{}") as {
      body: unknown;
      connects: Array<{ authority: string; auth: string }>;
      op: number;
    };
    expect(r.body).toEqual({ via: "tls-origin", echo: "ping" });
    expect(r.connects).toEqual([{ authority: `localhost:${r.op}`, auth: `Basic ${Buffer.from("u:p").toString("base64")}` }]);
  });
});
