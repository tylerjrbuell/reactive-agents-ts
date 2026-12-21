/**
 * Stateless Streamable HTTP / JSON-RPC router for the opt-in External Cortex MCP Server (`POST /mcp`).
 *
 * Security & protocol contract:
 * - Disabled by default (`config.enabled !== true`): returns 404 on every `/mcp` request.
 * - Protected by `request-guard.ts` (`Host`, `Origin`, `Sec-Fetch-Site`, `CORTEX_TOKEN`).
 * - Stateless: POST-only (405 with `Allow: POST` on other methods), 1 MiB body cap, at most
 *   one `tools/call` per JSON-RPC batch.
 * - Read-only by default: unauthorized `tools/call` for any write tool is rejected before
 *   reaching the transport with structured JSON-RPC error `code: -32003` (`data.code: "scope_denied"`).
 * - Supports both MCP v2 (`createMcpHandler`) and 2025-era Streamable HTTP JSON responses
 *   (`WebStandardStreamableHTTPServerTransport` with `enableJsonResponse: true`).
 */
import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { Elysia } from "elysia";
import {
  buildExternalMcpServer,
  isCortexMcpWriteTool,
  type ExternalMcpDeps,
} from "../services/external-mcp-server.js";
import type { CortexMcpConfig, CortexMcpScope } from "../types.js";

/** Maximum request body size for `/mcp` JSON-RPC payloads (1 MiB). */
const MAX_BODY_BYTES = 1024 * 1024;

/** JSON-RPC error code for unauthorized write-scope tool calls. */
export const MCP_SCOPE_DENIED_ERROR_CODE = -32003;

function jsonRpcError(
  status: number,
  message: string,
  opts?: {
    readonly code?: number;
    readonly id?: string | number | null;
    readonly data?: Readonly<Record<string, unknown>>;
    readonly headers?: Readonly<Record<string, string>>;
  },
): Response {
  const code = opts?.code ?? -32000;
  const id = opts?.id ?? null;
  const error: Record<string, unknown> = {
    code,
    message,
    ...(opts?.data !== undefined ? { data: opts.data } : {}),
  };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error }), {
    status,
    headers: { "content-type": "application/json", ...(opts?.headers ?? {}) },
  });
}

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

function toolCallCount(body: unknown): number {
  const messages: readonly unknown[] = Array.isArray(body) ? body : [body];
  return messages.filter(
    (m) => typeof m === "object" && m !== null && "method" in m && (m as { readonly method?: unknown }).method === "tools/call",
  ).length;
}

interface DeniedWriteCall {
  readonly id: string | number | null;
  readonly tool: string;
}

function findDeniedWriteToolCall(body: unknown): DeniedWriteCall | undefined {
  const messages: readonly unknown[] = Array.isArray(body) ? body : [body];
  for (const m of messages) {
    if (typeof m !== "object" || m === null) continue;
    const rec = m as Readonly<Record<string, unknown>>;
    if (rec.method !== "tools/call") continue;
    const params = rec.params;
    if (typeof params !== "object" || params === null) continue;
    const name = (params as Readonly<Record<string, unknown>>).name;
    if (typeof name === "string" && isCortexMcpWriteTool(name)) {
      const rawId = rec.id;
      const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
      return { id, tool: name };
    }
  }
  return undefined;
}

function normalizeScopes(scopes: readonly CortexMcpScope[] | undefined): readonly CortexMcpScope[] {
  if (!scopes || scopes.length === 0) return ["read"];
  return scopes.includes("write") ? ["read", "write"] : ["read"];
}

/** Options for {@link externalMcpRouter}. */
export interface ExternalMcpRouterOptions {
  readonly config: CortexMcpConfig;
  readonly deps: ExternalMcpDeps;
}

/**
 * Create the Elysia router exposing `POST /mcp` when `config.enabled` is true
 * (and returning 404 on `/mcp` when disabled).
 */
export function externalMcpRouter(options: ExternalMcpRouterOptions) {
  const enabled = options.config.enabled === true;
  const scopes = normalizeScopes(options.config.scopes);
  const writeEnabled = scopes.includes("write");

  const modernHandler = enabled
    ? createMcpHandler(() => buildExternalMcpServer(options.deps, scopes), {
        legacy: "reject",
        maxRequestBodySize: MAX_BODY_BYTES,
      })
    : undefined;

  const handleLegacy = async (req: Request, parsedBody: unknown): Promise<Response> => {
    const server = buildExternalMcpServer(options.deps, scopes);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY_BYTES,
    });
    await server.connect(transport);

    let onAbort = (): void => undefined;
    const dropped = new Promise<Response>((resolve) => {
      onAbort = () => {
        void server.close();
        resolve(new Response(null, { status: 499 }));
      };
    });
    req.signal.addEventListener("abort", onAbort, { once: true });
    if (req.signal.aborted) onAbort();

    try {
      return await Promise.race([transport.handleRequest(req, { parsedBody }), dropped]);
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      await server.close();
    }
  };

  const handleRequest = async (request: Request): Promise<Response> => {
    if (!enabled || !modernHandler) {
      return new Response(JSON.stringify({ error: "Not Found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }

    if (request.method !== "POST") {
      return jsonRpcError(405, "Method Not Allowed: Cortex MCP endpoint is stateless and accepts POST only", {
        headers: { Allow: "POST" },
      });
    }

    const text = await readCappedText(request, MAX_BODY_BYTES);
    if (text === undefined) {
      return jsonRpcError(413, "Request body too large");
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      return jsonRpcError(400, "Parse error: Invalid JSON", { code: -32700 });
    }

    if (toolCallCount(parsedBody) > 1) {
      return jsonRpcError(400, "Invalid Request: at most one tools/call per request", { code: -32600 });
    }

    if (!writeEnabled) {
      const denied = findDeniedWriteToolCall(parsedBody);
      if (denied !== undefined) {
        return jsonRpcError(
          200,
          `Forbidden: tool '${denied.tool}' requires 'write' scope. Enable with --mcp-scopes read,write or CORTEX_MCP_SCOPES=read,write.`,
          {
            code: MCP_SCOPE_DENIED_ERROR_CODE,
            id: denied.id,
            data: {
              code: "scope_denied",
              requiredScope: "write",
              tool: denied.tool,
            },
          },
        );
      }
    }

    const legacy = await isLegacyRequest(request, parsedBody, { maxRequestBodySize: MAX_BODY_BYTES });
    if (legacy) {
      return handleLegacy(request, parsedBody);
    }
    return modernHandler.fetch(request, { parsedBody });
  };

  return new Elysia().all("/mcp", ({ request }) => handleRequest(request), { parse: "none" });
}
