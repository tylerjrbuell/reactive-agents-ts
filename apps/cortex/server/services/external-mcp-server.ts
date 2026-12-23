/**
 * Opt-in External Cortex MCP Server facade (`POST /mcp`).
 *
 * Projects all MCP tools and execution directly from the unified typed `CortexOp`
 * registry (`apps/cortex/server/ops/registry.ts`) with zero hand-duplicated tool
 * schemas or service handlers.
 *
 * Security model:
 * - Read-only by default (`scopes: ["read"]`).
 * - Write tools (`effect !== "read"`) are only registered and callable when `"write"`
 *   is explicitly enabled.
 * - Defense-in-depth secret sanitization (`sanitizeMcpPayload`) wraps every response.
 */
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { Effect, Either, Layer } from "effect";
import {
  getCortexOpByMcpName,
  projectOpsToMcpTools,
  type CortexOpDeps,
} from "../ops/registry.js";
import type { CortexMcpScope } from "../types.js";
import type { AutonomicsDb, AutonomicsGateway } from "./autonomics.js";
import type { BotInboxOptions } from "./bot-inbox.js";
import type { OllamaEndpointStore } from "./ollama-cloud.js";
import type { ProviderKeyStore } from "./provider-key-store.js";
import type { RunCauseReader } from "./run-cause.js";
import type { RunFactsReader } from "./run-facts-reader.js";
import type { CortexRunnerService } from "./runner-service.js";
import { scrubSecrets } from "./secret-scrub.js";
import type { CortexStoreService } from "./store-service.js";

/** Read-only MCP tool names exposed when `"read"` scope is enabled (default). */
export const CORTEX_MCP_READ_TOOLS = [
  "cortex_list_bots",
  "cortex_get_bot",
  "cortex_list_triggers",
  "cortex_get_trigger",
  "cortex_list_trigger_firings",
  "cortex_list_runs",
  "cortex_get_run",
  "cortex_get_run_assessment",
  "cortex_list_inbox",
  "cortex_get_inbox_work_item",
  "cortex_get_settings",
  "cortex_validate_automation_readiness",
] as const;

/** Write MCP tool names exposed only when `"write"` scope is explicitly enabled. */
export const CORTEX_MCP_WRITE_TOOLS = [
  "cortex_create_bot",
  "cortex_update_bot",
  "cortex_scaffold_automation_bot",
  "cortex_create_trigger",
  "cortex_update_trigger",
  "cortex_toggle_trigger",
  "cortex_start_run",
  "cortex_stop_run",
  "cortex_answer_inbox_gate",
  "cortex_update_settings",
] as const;

/** Union of read-only Cortex MCP tool names. */
export type CortexMcpReadToolName = (typeof CORTEX_MCP_READ_TOOLS)[number];
/** Union of write Cortex MCP tool names. */
export type CortexMcpWriteToolName = (typeof CORTEX_MCP_WRITE_TOOLS)[number];
/** Union of all Cortex MCP tool names. */
export type CortexMcpToolName = CortexMcpReadToolName | CortexMcpWriteToolName;

/** True when `toolName` is a Cortex write MCP tool requiring `"write"` scope. */
export function isCortexMcpWriteTool(toolName: string): toolName is CortexMcpWriteToolName {
  const op = getCortexOpByMcpName(toolName);
  return op !== undefined && op.effect !== "read";
}

/** True when `toolName` is a Cortex read-only MCP tool. */
export function isCortexMcpReadTool(toolName: string): toolName is CortexMcpReadToolName {
  const op = getCortexOpByMcpName(toolName);
  return op !== undefined && op.effect === "read";
}

// ─── Secret-Safe Defense-in-Depth ───────────────────────────────────────────

/** Replacement marker used for redacted secret fields and token prefixes. */
export const MCP_REDACTED = "[REDACTED]";

const NON_SECRET_TOKEN_COUNT_RE =
  /^(?:(?:max|min|total|input|output|prompt|completion|cached)tokens?|tokens?(?:used|count|limit|budget|persecond|rate))$/i;

const SECRET_FIELD_KEY_RE =
  /(?:api[_-]?key|secret|password|passwd|authorization|auth[_-]?header|bearer|private[_-]?key|credentials|env[_-]?secrets|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|bot[_-]?token|session[_-]?token|[_-]token$|^token$)/i;

const SECRET_VALUE_PATTERNS: readonly Readonly<{ readonly re: RegExp; readonly replace: string }>[] = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: `Bearer ${MCP_REDACTED}` },
  { re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, replace: `Basic ${MCP_REDACTED}` },
  { re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: MCP_REDACTED },
  { re: /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, replace: MCP_REDACTED },
  { re: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replace: MCP_REDACTED },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: MCP_REDACTED },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: MCP_REDACTED },
];

function isSecretFieldKey(key: string): boolean {
  if (NON_SECRET_TOKEN_COUNT_RE.test(key)) return false;
  return SECRET_FIELD_KEY_RE.test(key);
}

function sanitizeString(input: string): string {
  let out = input;
  for (const { re, replace } of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

function isPlainObject(node: unknown): node is Record<string, unknown> {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
  const proto = Object.getPrototypeOf(node);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively sanitize an MCP response payload:
 * 1. Runs `scrubSecrets` (replacing any registered `{{secret.NAME}}` values).
 * 2. Redacts values under secret/credential object keys (while preserving token count metrics).
 * 3. Redacts common secret string prefixes (`sk-`, `ghp_`, `xoxb-`, `Bearer `, `AIza...`).
 */
export function sanitizeMcpPayload<T>(value: T): T {
  const scrubbed = scrubSecrets(value);
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") return sanitizeString(node);
    if (Array.isArray(node)) return node.map(visit);
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (isSecretFieldKey(k)) {
          out[k] = MCP_REDACTED;
        } else {
          out[k] = visit(v);
        }
      }
      return out;
    }
    return node;
  };
  return visit(scrubbed) as T;
}

// ─── Dependencies & Server Projection ───────────────────────────────────────

/** Shared Cortex services injected into the external MCP server facade. */
export interface ExternalMcpDeps extends CortexOpDeps {
  readonly db: AutonomicsDb;
  readonly gateway: AutonomicsGateway;
  readonly storeLayer: Layer.Layer<CortexStoreService>;
  readonly runnerLayer: Layer.Layer<CortexRunnerService>;
  readonly runCauseReader: RunCauseReader;
  readonly runFactsReader?: RunFactsReader;
  readonly inboxOpts: BotInboxOptions;
  readonly providerKeys: ProviderKeyStore;
  readonly ollamaEndpoint: OllamaEndpointStore;
  readonly version?: string;
}

function argsRecord(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (isPlainObject(raw)) return raw;
  throw new ProtocolError(INVALID_PARAMS, "Tool arguments must be a JSON object.");
}

function jsonResult(payload: unknown, isError = false): CallToolResult {
  const safe = sanitizeMcpPayload(payload);
  const structuredContent = isPlainObject(safe) ? safe : { result: safe };
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Build a stateless MCP `Server` instance for Cortex projected directly from the
 * `CortexOp` registry over the provided shared services and enabled scopes.
 *
 * - Read-only scope exposes only read ops (`effect === "read"`).
 * - Write scope additionally exposes write/destructive ops.
 * - All responses pass through {@link sanitizeMcpPayload}.
 */
export function buildExternalMcpServer(
  deps: ExternalMcpDeps,
  scopes: readonly CortexMcpScope[] = ["read"],
): Server {
  const writeEnabled = scopes.includes("write");
  const tools = projectOpsToMcpTools(scopes);

  const server = new Server(
    { name: "cortex", version: deps.version ?? "0.22.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", () => ({ tools }));

  server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
    const toolName = request.params.name;
    const args = argsRecord(request.params.arguments);
    const op = getCortexOpByMcpName(toolName);

    if (!op) {
      throw new ProtocolError(INVALID_PARAMS, "Unknown tool");
    }

    if (op.effect !== "read" && !writeEnabled) {
      return jsonResult(
        {
          error: `Forbidden: tool '${toolName}' requires 'write' scope. Enable with --mcp-scopes read,write or CORTEX_MCP_SCOPES=read,write.`,
          code: "scope_denied",
          requiredScope: "write",
          tool: toolName,
        },
        true,
      );
    }

    const outcome = await Effect.runPromise(Effect.either(op.run(deps, args)));
    if (Either.isRight(outcome)) {
      return jsonResult(outcome.right);
    }

    const err = outcome.left;
    if (err.protocolInvalidParams) {
      throw new ProtocolError(INVALID_PARAMS, err.message);
    }

    return jsonResult(
      {
        error: err.message,
        code: err.code,
        ...(err.details ?? {}),
      },
      true,
    );
  });

  return server;
}
