import type { MCPServerConfig } from "@reactive-agents/runtime";

import { parseMcpAuthBody } from "./mcp-auth-config.js";

const TRANSPORTS = new Set(["stdio", "sse", "websocket", "streamable-http"]);
const TRUST_MODES = new Set(["ask", "trust-hints", "read-only-server", "trust-all"]);

const isEmptyObject = (v: unknown): boolean => v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0;

/**
 * When `transport` is omitted and only an HTTP(S) endpoint is given, pick the MCP wire mode.
 * Paths ending in `/mcp` are usually MCP streamable HTTP (POST + optional SSE in body), e.g. Context7.
 * Other URLs default to legacy SSE (GET event stream + POST JSON-RPC on the same base), e.g. `/sse`.
 */
export function inferHttpMcpTransport(endpoint: string): "sse" | "streamable-http" {
  try {
    const trimmed = endpoint.trim();
    const base = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
    const u = new URL(base);
    const p = (u.pathname.replace(/\/+$/, "") || "/").toLowerCase();
    if (p === "/mcp" || p.endsWith("/mcp")) return "streamable-http";
    return "sse";
  } catch {
    return "sse";
  }
}

/**
 * Fix configs where `transport` is wrongly `sse` for a streamable-HTTP `/mcp` endpoint (common in pasted JSON).
 * Safe to call on every load from DB or after {@link parseConfigBody}.
 */
export function normalizeMcpHttpTransport(cfg: MCPServerConfig): MCPServerConfig {
  if (
    cfg.transport === "sse" &&
    typeof cfg.endpoint === "string" &&
    cfg.endpoint.trim() &&
    inferHttpMcpTransport(cfg.endpoint) === "streamable-http"
  ) {
    return { ...cfg, transport: "streamable-http" };
  }
  return cfg;
}

/**
 * Parse request body into a single {@link MCPServerConfig} (shared with POST /api/mcp-servers).
 * Accepts `url` as an alias for `endpoint` and infers `transport` when omitted.
 */
export function parseConfigBody(body: Record<string, unknown>): MCPServerConfig | null {
  const b = { ...body };
  if (typeof b.url === "string" && b.url.trim()) {
    const ep = typeof b.endpoint === "string" ? b.endpoint.trim() : "";
    if (!ep) b.endpoint = b.url.trim();
    delete b.url;
  }
  if (typeof b.transport !== "string" || !TRANSPORTS.has(b.transport)) {
    const endpoint = typeof b.endpoint === "string" ? b.endpoint.trim() : "";
    const hasCmd = typeof b.command === "string" && b.command.trim().length > 0;
    const hasArgs = Array.isArray(b.args) && b.args.length > 0;
    if (endpoint) b.transport = inferHttpMcpTransport(endpoint);
    else if (hasCmd || hasArgs) b.transport = "stdio";
    else return null;
  }
  const name = typeof b.name === "string" ? b.name.trim() : "";
  const transport = b.transport as string;
  if (!name || !TRANSPORTS.has(transport)) return null;
  const cfg: MCPServerConfig = {
    name,
    transport: transport as "stdio" | "sse" | "websocket" | "streamable-http",
  };
  if (typeof b.command === "string" && b.command.trim()) cfg.command = b.command.trim();
  if (Array.isArray(b.args)) {
    const args = b.args.filter((a): a is string => typeof a === "string");
    if (args.length > 0) cfg.args = args;
  }
  if (typeof b.cwd === "string" && b.cwd.trim()) cfg.cwd = b.cwd.trim();
  if (b.env && typeof b.env === "object" && !Array.isArray(b.env)) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.env as Record<string, unknown>)) {
      if (typeof v === "string") env[k] = v;
    }
    if (Object.keys(env).length > 0) cfg.env = env;
  }
  if (typeof b.endpoint === "string" && b.endpoint.trim()) cfg.endpoint = b.endpoint.trim();
  if (b.headers && typeof b.headers === "object" && !Array.isArray(b.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.headers as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
    }
    if (Object.keys(headers).length > 0) cfg.headers = headers;
  }
  // Operator read-only promise (framework `MCPServerConfig.readOnly`): `true` = every tool, or the named tools.
  // `false` / empty list is "not declared", so it is not stored.
  if (b.readOnly === true) cfg.readOnly = true;
  else if (Array.isArray(b.readOnly)) {
    const names = b.readOnly.filter((n): n is string => typeof n === "string").map((n) => n.trim()).filter(Boolean);
    if (names.length > 0) cfg.readOnly = names;
  }
  if (typeof b.trustAnnotations === "boolean") cfg.trustAnnotations = b.trustAnnotations;
  if (typeof b.trustMode === "string" && TRUST_MODES.has(b.trustMode)) {
    cfg.trustMode = b.trustMode as NonNullable<MCPServerConfig["trustMode"]>;
  }
  // `auth`: an OAuth object, or `false` (never reuse a stored login); only for HTTP transports. An
  // empty object is "no auth" (a cleared form field); anything else invalid refuses the config.
  const emptyAuth = isEmptyObject(b.auth);
  const auth = emptyAuth || b.auth === null ? undefined : parseMcpAuthBody(b.auth);
  if (auth === null) return null;
  if (auth !== undefined) {
    if (transport === "stdio") return null;
    cfg.auth = auth;
  }

  return normalizeMcpHttpTransport(cfg);
}

function normalizeOne(raw: Record<string, unknown>, nameFromKey?: string): MCPServerConfig | null {
  const merged = { ...raw };
  const innerName = typeof merged.name === "string" ? merged.name.trim() : "";
  if (!innerName && nameFromKey) merged.name = nameFromKey;
  return parseConfigBody(merged);
}

/**
 * Expand pasted JSON into zero or more configs:
 * - A single config object
 * - An array of config objects
 * - `{ "servers": [...] }`
 * - Cursor-style `{ "mcpServers": { "my-server": { command, args, ... } } }`
 */
export function expandMcpConfigsFromJson(parsed: unknown): MCPServerConfig[] {
  const out: MCPServerConfig[] = [];
  if (parsed == null) return out;

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const c = normalizeOne(item as Record<string, unknown>);
        if (c) out.push(c);
      }
    }
    return out;
  }

  if (typeof parsed !== "object") return out;
  const o = parsed as Record<string, unknown>;

  if (Array.isArray(o.servers)) {
    return expandMcpConfigsFromJson(o.servers);
  }

  const mcp = o.mcpServers;
  if (mcp && typeof mcp === "object" && !Array.isArray(mcp)) {
    for (const [key, v] of Object.entries(mcp as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const c = normalizeOne(v as Record<string, unknown>, key);
      if (c) out.push(c);
    }
    return out;
  }

  const c = normalizeOne(o);
  if (c) out.push(c);
  return out;
}
