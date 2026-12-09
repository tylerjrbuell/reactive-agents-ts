// packages/llm-provider/src/providers/proxy-fetch.ts
//
// One place that makes provider HTTP honour the standard proxy environment
// (HTTPS_PROXY / HTTP_PROXY / NO_PROXY, either case). Node's global fetch and
// the vendor SDKs ignore those variables, so an egress allow-list proxy was
// silently bypassed. With no proxy variable set every export here is a
// pass-through: `proxyFetch()` returns undefined (SDK clients keep their exact
// construction) and `providerFetch` calls the global fetch unchanged.
//
// Runtimes: Bun fetch has a native per-request `proxy` option. Node gets a
// small node:http/node:https implementation (CONNECT tunnel for https targets,
// absolute-URI forwarding for http targets), so no new dependency is needed.
//
// Boundary note: this file is the deliberate non-Effect I/O boundary. It must
// look like the global `fetch` (Promise-returning, rejecting with TypeError),
// so raw Promise, async/await and thrown failures are intentional here; callers
// inside Effect wrap it with Effect.tryPromise. Only http:// proxy URLs are
// supported (CONNECT / absolute-URI over plain TCP to the proxy); an https://
// proxy URL fails with a message naming the variable and this limit.
//
// Security: a proxy URL can carry user:pass. The credentials go only into the
// Proxy-Authorization header; they never appear in an error message.

import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import type { Duplex } from "node:stream";
import { isBun } from "@reactive-agents/runtime-shim";

type Env = Readonly<Record<string, string | undefined>>;

const pick = (env: Env, lower: string): string | undefined => {
  const v = env[lower] ?? env[lower.toUpperCase()];
  return v !== undefined && v.trim() !== "" ? v.trim() : undefined;
};

const defaultPort = (protocol: string): string => (protocol === "https:" ? "443" : "80");

/** True when NO_PROXY (host, .suffix, *.suffix, host:port, or `*`) covers the target. */
export const isNoProxyMatch = (target: URL, noProxy: string | undefined): boolean => {
  if (noProxy === undefined) return false;
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = target.port || defaultPort(target.protocol);
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return true;
    const m = /^(.*?)(?::(\d+))?$/.exec(entry);
    const entryPort = m?.[2];
    let entryHost = (m?.[1] ?? entry).replace(/^\[|\]$/g, "");
    if (entryPort !== undefined && entryPort !== port) continue;
    entryHost = entryHost.replace(/^\*?\./, "");
    if (entryHost === "") continue;
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
};

/**
 * The proxy URL a request to `target` must use, or undefined for a direct
 * connection (no proxy variable set, or NO_PROXY covers the target). https
 * targets use HTTPS_PROXY and fall back to HTTP_PROXY, so an egress proxy set
 * only through HTTP_PROXY still governs an API key's destination.
 */
export const resolveProxyFor = (target: URL, env: Env = process.env): URL | undefined => {
  const raw =
    target.protocol === "https:"
      ? (pick(env, "https_proxy") ?? pick(env, "http_proxy"))
      : (pick(env, "http_proxy") ?? undefined);
  if (raw === undefined) return undefined;
  if (isNoProxyMatch(target, pick(env, "no_proxy"))) return undefined;
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    return undefined;
  }
};

/** True when any proxy variable is set (cheap gate for SDK construction). */
export const proxyEnvConfigured = (env: Env = process.env): boolean =>
  pick(env, "https_proxy") !== undefined || pick(env, "http_proxy") !== undefined;

const proxyAuthHeader = (proxy: URL): string | undefined =>
  proxy.username === "" && proxy.password === ""
    ? undefined
    : `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;

/** A fetch failure that never carries proxy credentials in its text. */
const proxyFailure = (what: string, proxy: URL, cause: unknown): TypeError =>
  new TypeError(`fetch failed: ${what} via proxy ${proxy.host}`, { cause });

/** Open a CONNECT tunnel through `proxy` to host:port; resolves the raw socket. */
const openTunnel = (proxy: URL, host: string, port: string, signal?: AbortSignal): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    const authority = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    const auth = proxyAuthHeader(proxy);
    // Raw socket handshake (not http.request): works the same on Node and Bun.
    const socket = net.connect(Number(proxy.port || "80"), proxy.hostname.replace(/^\[|\]$/g, ""));
    const fail = (e: unknown) => {
      settle();
      socket.destroy();
      reject(proxyFailure("CONNECT", proxy, e));
    };
    const onAbort = () => fail(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    // The caller's signal can outlive this request: drop the listener once the
    // handshake settles (the request phase has its own abort wiring).
    const settle = () => signal?.removeEventListener("abort", onAbort);
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      socket.pause();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString("latin1"))?.[1];
      if (status !== "200") return fail(`status ${status ?? "?"}`);
      const rest = head.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      settle();
      resolve(socket);
    };
    socket.on("data", onData);
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`,
      );
    });
  });

const toResponse = (res: http.IncomingMessage): Response => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (Array.isArray(v)) for (const item of v) headers.append(k, item);
    else if (v !== undefined) headers.set(k, v);
  }
  const status = res.statusCode ?? 502;
  const hasBody = status !== 204 && status !== 304 && status >= 200;
  // No backpressure: provider responses are small JSON or SSE.
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      res.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
      res.once("end", () => controller.close());
      res.once("error", (e) => controller.error(e));
    },
    cancel() {
      res.destroy();
    },
  });
  return new Response(hasBody ? body : null, {
    status,
    statusText: res.statusMessage ?? "",
    headers,
  });
};

/** Test seam: extra TLS options for the target connection (e.g. a test CA). */
export type NodeProxyFetchOptions = {
  readonly env?: Env;
  readonly tlsOptions?: tls.ConnectionOptions;
};

/**
 * A fetch that routes through the proxy named by the environment, using only
 * node: built-ins. Redirects are returned as-is (provider APIs do not redirect).
 * The body is buffered; streaming responses are streamed.
 */
export const makeNodeProxyFetch = (opts: NodeProxyFetchOptions = {}): typeof fetch => {
  const env = opts.env ?? process.env;
  const direct = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    globalThis.fetch(input, init);
  const run = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    const proxy = resolveProxyFor(target, env);
    if (proxy === undefined) return direct(input, init);
    if (proxy.protocol !== "http:") {
      const variable = target.protocol === "https:" ? "HTTPS_PROXY/HTTP_PROXY" : "HTTP_PROXY";
      // No proxy.href here: it could carry credentials.
      throw new TypeError(
        `fetch failed: ${variable} has unsupported scheme ${proxy.protocol}//; only http:// proxy URLs are supported (TLS to the proxy itself is not)`,
      );
    }
    const body = request.body === null ? undefined : Buffer.from(await request.arrayBuffer());
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => {
      headers[k] = v;
    });
    if (headers["accept-encoding"] === undefined) headers["accept-encoding"] = "identity";
    if (body !== undefined) headers["content-length"] = String(body.length);
    const signal = request.signal;
    return new Promise<Response>((resolve, reject) => {
      const finish = (req: http.ClientRequest) => {
        // The caller's signal can outlive this request: remove the listener
        // when the request closes (after the response body ends, so an abort
        // still cancels a streaming body) or errors.
        const onAbort = () => req.destroy();
        const settle = () => signal.removeEventListener("abort", onAbort);
        req.once("close", settle);
        req.once("response", (res) => resolve(toResponse(res)));
        req.once("error", (e) => {
          settle();
          reject(proxyFailure("request", proxy, e));
        });
        if (signal.aborted) req.destroy();
        else signal.addEventListener("abort", onAbort, { once: true });
        req.end(body);
      };
      if (target.protocol === "https:") {
        const host = target.hostname.replace(/^\[|\]$/g, "");
        void openTunnel(proxy, host, target.port || "443", signal).then((socket) => {
          const req = https.request({
            method: request.method,
            host,
            path: `${target.pathname}${target.search}`,
            headers: { ...headers, host: target.host },
            createConnection: () =>
              tls.connect({ socket, servername: host, ...(opts.tlsOptions ?? {}) }),
          });
          finish(req);
        }, reject);
        return;
      }
      const auth = proxyAuthHeader(proxy);
      finish(
        http.request({
          method: request.method,
          host: proxy.hostname,
          port: proxy.port || "80",
          path: target.href,
          headers: { ...headers, host: target.host, ...(auth ? { "proxy-authorization": auth } : {}) },
        }),
      );
    });
  };
  return Object.assign(run, { preconnect: globalThis.fetch.preconnect });
};

/** Bun: native per-request `proxy`, with NO_PROXY decided here. */
const makeBunProxyFetch = (env: Env): typeof fetch =>
  Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : "url" in input ? input.url : input.href);
      const proxy = resolveProxyFor(url, env);
      return globalThis.fetch(input, proxy === undefined ? init : { ...init, proxy: proxy.href });
    },
    { preconnect: globalThis.fetch.preconnect },
  );

/**
 * The fetch an SDK client should be built with, or undefined when no proxy
 * variable is set (keep the SDK's own construction). Read the env at call
 * time; SDK clients are cached, so they pick the env up when first built.
 */
export const proxyFetch = (env: Env = process.env): typeof fetch | undefined =>
  proxyEnvConfigured(env) ? (isBun ? makeBunProxyFetch(env) : makeNodeProxyFetch({ env })) : undefined;

/**
 * Drop-in for the global fetch in provider code: identical to it when no proxy
 * variable is set (the global is looked up at call time, so test stubs apply).
 */
export const providerFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> => (proxyFetch() ?? globalThis.fetch)(input, init);

/**
 * Fetch for an Ollama SDK client: carries `signal` on every request when given
 * and routes through the proxy when configured; undefined when neither applies.
 */
export const ollamaSdkFetch = (signal?: AbortSignal): typeof fetch | undefined => {
  const base = proxyFetch();
  if (signal === undefined) return base;
  const inner = base ?? globalThis.fetch;
  return Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> =>
      inner(input, { ...init, signal }),
    { preconnect: globalThis.fetch.preconnect },
  );
};
