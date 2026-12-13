import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { secureServe } from "@reactive-agents/runtime-shim";
import {
  buildAgentMcpServer,
  checkResponseFormat,
  checkRunTimeoutMs,
  createRunSlots,
  DEFAULT_RUN_TIMEOUT_MS,
  type AgentMcpServerOptions,
} from "./agent-mcp-server.js";
import { McpServerConfigError } from "./errors.js";
import { createOAuthGate, type McpOAuthOptions } from "./oauth.js";

/** Options for {@link serveAgentMcpHttp}. */
export interface ServeAgentMcpHttpOptions extends AgentMcpServerOptions {
  /** Port to bind. `0` picks a free port (read it from the result). Defaults to `3001`. */
  readonly port?: number;
  /** Interface to bind. Defaults to `127.0.0.1`. A non-loopback bind requires `token` or `oauth`. */
  readonly hostname?: string;
  /** Static bearer token required on every request (`Authorization: Bearer <token>`). Exclusive with `oauth`. */
  readonly token?: string;
  /**
   * OAuth 2.1 resource-server mode: validate access tokens from an external
   * authorization server and serve RFC 9728 metadata. Exclusive with `token`.
   */
  readonly oauth?: McpOAuthOptions;
  /** Endpoint path. Defaults to `/mcp`. Every other path gets 404. */
  readonly path?: string;
  /**
   * Hostnames (no port) accepted in the `Host` header, for DNS-rebinding protection.
   * IPv6 literals go in brackets (`[::1]`). Defaults to `localhost`, `127.0.0.1`, `[::1]`
   * for a loopback bind and to the bound hostname otherwise. A wildcard bind
   * (`0.0.0.0`, `::`) has no usable default and must set this. Entries are normalized
   * at startup (lowercase; bare IPv6 gets brackets); an entry with a port is refused.
   */
  readonly allowedHosts?: readonly string[];
  /**
   * Exact `Origin` values (`scheme://host[:port]`) accepted from browser clients.
   * Defaults to none: a request carrying any `Origin` header gets 403. Requests
   * without `Origin` (desktop hosts, CLIs, server-side clients) are allowed.
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * How legacy (2025-era, non-envelope) HTTP requests are handled:
   * - `"stateless"` (default) — served per-request via stateless streamable HTTP (JSON responses) alongside MCP v2 (`2026-07-28`).
   * - `"reject"` — strict MCP v2 mode; legacy requests receive an unsupported-protocol-version error.
   */
  readonly legacy?: "stateless" | "reject";
}

/** A running MCP HTTP server. */
export interface AgentMcpHttpServer {
  /** The bound port (the real one when `port: 0` was passed). */
  readonly port: number;
  /** Full endpoint URL, for example `http://127.0.0.1:3001/mcp`. */
  readonly url: string;
  /** Stop listening and close open connections. */
  stop(): Promise<void>;
}

/** Default port; `agent.serveA2A()` uses 3000, so both can run side by side. */
const DEFAULT_PORT = 3001;
const DEFAULT_PATH = "/mcp";
/** Same cap as `secureServe`'s default, applied by the transport to bodies without Content-Length. */
const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const LOOPBACK_HOST_HEADER_NAMES = ["localhost", "127.0.0.1", "[::1]"];
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

/** Hostname as it appears in a URL or Host header: IPv6 literals bracketed. */
function urlHost(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}

/**
 * JSON-RPC error response in the shape the SDK transport uses for its own rejections.
 * Messages are fixed strings: request values (Host, Origin, body) are never echoed.
 */
function jsonRpcError(status: number, message: string, headers?: Record<string, string>, code = -32000): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** Hostname from a Host header value (port dropped, IPv6 kept bracketed), or undefined when unparseable. */
function hostnameOf(hostHeader: string): string | undefined {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return undefined;
  }
}

/**
 * A configured host name in the form a parsed `Host` header takes: lowercase, IPv6
 * bracketed and compressed. Refuses values with a port or that do not parse.
 */
function normalizeAllowedHost(value: string): string {
  // urlHost brackets anything with a colon, so "host:8080" becomes an invalid IPv6
  // literal. A bracketed entry must end at its bracket ("[::1]:80" carries a port, and
  // URL drops a default port, so `url.port` cannot be the check).
  const candidate = urlHost(value.trim());
  try {
    const url = new URL(`http://${candidate}`);
    if (!candidate.startsWith("[") || candidate.endsWith("]")) return url.hostname;
  } catch {
    // fall through to the config error
  }
  throw new McpServerConfigError(
    `serveAgentMcpHttp: allowedHosts entry ${JSON.stringify(value)} is not a hostname (no port; IPv6 like [::1]).`,
  );
}

/** The request body as text, or `undefined` once it passes `max` bytes (reading stops there). */
async function readCappedText(req: Request, max: number): Promise<string | undefined> {
  if (req.body === null) return "";
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Number of `tools/call` requests in a parsed JSON-RPC body (a batch or one message). */
function toolCallCount(body: unknown): number {
  const messages: readonly unknown[] = Array.isArray(body) ? body : [body];
  return messages.filter(
    (m) => typeof m === "object" && m !== null && "method" in m && m.method === "tools/call",
  ).length;
}

/**
 * Serve an agent as an MCP server over streamable HTTP.
 *
 * - **Stateless.** Every POST gets a fresh server and transport; there are no session
 *   IDs to hijack. If a stateful mode is ever added, session IDs MUST come from
 *   `crypto.randomUUID()` and be bound to the authenticated principal.
 * - **All HTTP goes through `secureServe`:** loopback by default, non-loopback bind
 *   refused without `token` or `oauth`, bearer check in constant time, 1 MiB body cap.
 * - **OAuth 2.1 resource server** (`oauth`): JWT/JWKS or custom verification through
 *   `secureServe`'s `authenticate` hook, RFC 9728 metadata, RFC 8707 audience binding.
 * - **DNS-rebinding protection** (MCP streamable HTTP transport: servers MUST validate
 *   `Origin`): `Host` must name an allowed hostname and any `Origin` must be allowed,
 *   else 403. Done here rather than through the SDK transport's `allowedHosts` /
 *   `allowedOrigins`, which SDK 1.32 deprecates in favour of external middleware.
 * - POST only; GET and DELETE get 405 (no standalone SSE stream, no sessions).
 * - **Bounded work.** A JSON-RPC batch with more than one `tools/call` gets 400 before
 *   any handler runs, `maxConcurrentRuns` (default 4) caps runs across all requests, and
 *   `runTimeoutMs` (default 5 minutes) bounds each run.
 * - Error responses carry fixed messages: no Host, Origin, tool name or executor error
 *   text goes back to the caller (`onError` receives executor errors).
 * - Closing the HTTP request aborts the executor's `signal`.
 *
 * @example
 * ```ts
 * const server = await serveAgentMcpHttp({
 *   name: "researcher",
 *   description: "Researches a topic and returns a cited summary",
 *   executor: async (input) => ({ output: await research(input), success: true }),
 * });
 * console.log(server.url); // http://127.0.0.1:3001/mcp
 * await server.stop();
 * ```
 */
export async function serveAgentMcpHttp(options: ServeAgentMcpHttpOptions): Promise<AgentMcpHttpServer> {
  const hostname = options.hostname ?? "127.0.0.1";
  const path = options.path ?? DEFAULT_PATH;
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  if (options.token !== undefined && options.oauth !== undefined) {
    throw new McpServerConfigError("serveAgentMcpHttp: `token` and `oauth` are mutually exclusive. Pass one auth mode.");
  }

  let allowedHosts: ReadonlySet<string>;
  if (options.allowedHosts !== undefined) {
    allowedHosts = new Set(options.allowedHosts.map(normalizeAllowedHost));
  } else if (LOOPBACK_HOSTS.has(hostname)) {
    allowedHosts = new Set(LOOPBACK_HOST_HEADER_NAMES);
  } else if (WILDCARD_HOSTS.has(hostname)) {
    throw new McpServerConfigError(
      `serveAgentMcpHttp: binding "${hostname}" needs \`allowedHosts\` (the hostnames clients use to reach this server), ` +
        `for DNS-rebinding protection.`,
    );
  } else {
    allowedHosts = new Set([normalizeAllowedHost(hostname)]);
  }
  // One counter for the whole server: every request builds a fresh MCP server around it.
  const slots = createRunSlots(options.maxConcurrentRuns);
  // Checked here, once, so a bad value fails at startup rather than inside a request handler.
  checkRunTimeoutMs(options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
  checkResponseFormat(options.responseFormat ?? "text");

  // MCP v2 (2026-07-28) stateless handler: answers `server/discover` (with cacheHints), validates
  // `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers, and serves one JSON body per exchange.
  const modernHandler = createMcpHandler(() => buildAgentMcpServer(options, slots).server, {
    legacy: "reject",
    maxRequestBodySize: MAX_BODY_BYTES,
  });

  const handleLegacy = async (req: Request, parsedBody: unknown): Promise<Response> => {
    const agentServer = buildAgentMcpServer(options, slots);
    // Stateless 2025-era fallback: no `sessionIdGenerator`, JSON responses so single-body callers stay compatible.
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY_BYTES,
    });
    await agentServer.connect(transport);
    // A dropped connection closes the server, which aborts in-flight handlers (the executor's
    // `signal`). The transport never answers a closed request, so settle the handler here too;
    // otherwise `stop()` waits on it forever. Nobody reads the 499 (client closed request).
    let onAbort = (): void => undefined;
    const dropped = new Promise<Response>((resolve) => {
      onAbort = () => {
        void agentServer.close();
        resolve(new Response(null, { status: 499 }));
      };
    });
    req.signal.addEventListener("abort", onAbort, { once: true });
    if (req.signal.aborted) onAbort();
    try {
      return await Promise.race([transport.handleRequest(req, { parsedBody }), dropped]);
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      await agentServer.close();
    }
  };

  const handle = async (req: Request): Promise<Response> => {
    if (new URL(req.url).pathname !== path) return new Response("Not Found", { status: 404 });

    const hostHeader = req.headers.get("host");
    const requestHost = hostHeader === null ? undefined : hostnameOf(hostHeader);
    if (requestHost === undefined || !allowedHosts.has(requestHost)) {
      return jsonRpcError(403, "Forbidden: Invalid Host header");
    }
    const origin = req.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) {
      return jsonRpcError(403, "Forbidden: Invalid Origin header");
    }
    if (req.method !== "POST") {
      return jsonRpcError(405, "Method Not Allowed: this server is stateless and accepts POST only", { Allow: "POST" });
    }

    // Parse here (same cap as the transport) so a batch is bounded before any handler runs:
    // one POST carrying many tools/call would otherwise start that many agent runs.
    const text = await readCappedText(req, MAX_BODY_BYTES);
    if (text === undefined) return jsonRpcError(413, "Request body too large");
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      return jsonRpcError(400, "Parse error: Invalid JSON", undefined, -32700);
    }
    if (toolCallCount(parsedBody) > 1) {
      return jsonRpcError(400, "Invalid Request: at most one tools/call per request", undefined, -32600);
    }

    const legacy = await isLegacyRequest(req, parsedBody, { maxRequestBodySize: MAX_BODY_BYTES });
    if (legacy && options.legacy !== "reject") {
      return handleLegacy(req, parsedBody);
    }
    return modernHandler.fetch(req, { parsedBody });
  };

  const bind = { port: options.port ?? DEFAULT_PORT, hostname };
  const gate = options.oauth === undefined ? undefined : createOAuthGate(options.oauth);
  const server =
    gate === undefined
      ? await secureServe({ ...bind, token: options.token, fetch: handle })
      : await secureServe({
          ...bind,
          authenticate: gate.authenticate,
          // Only the access decision crosses here; the token and its claims never reach the executor.
          fetch: (req, access) => (access === "metadata" ? gate.metadata(req) : handle(req)),
        });
  return {
    port: server.port,
    url: `http://${urlHost(hostname)}:${server.port}${path}`,
    stop: async () => {
      await modernHandler.close();
      await server.stop(true);
    },
  };
}
