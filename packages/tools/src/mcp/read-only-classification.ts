import { computeMCPAnnotationsHash, sha256Hex, type MCPTrustMode } from "@reactive-agents/core";
import type { ApprovalPosture } from "../governance/approval-posture.js";
import type { ToolEffect } from "../read-only.js";
import type { MCPToolSchema } from "../types.js";

/**
 * The slice of MCP tool annotations read-only classification looks at
 * (MCP spec `ToolAnnotations`). All hints are advisory and server-supplied.
 */
export type MCPToolAnnotations = NonNullable<MCPToolSchema["annotations"]>;

/**
 * Operator-declared read-only marking for an MCP server. The operator's
 * promise, never inferred from server output.
 */
export interface MCPReadOnlyDeclaration {
  /**
   * - `true` — the operator promises EVERY tool on this server is read-only.
   * - `string[]` — only the listed tool names (without the `server/` prefix).
   */
  readonly readOnly?: boolean | readonly string[];
  /**
   * Operator trusts this server's `readOnlyHint` annotation. Without it the
   * annotation is ignored: a malicious or buggy server can lie.
   */
  readonly trustAnnotations?: boolean;
  /**
   * Operator-declared trust mode for this MCP server. Takes precedence over
   * legacy `readOnly: true` / `trustAnnotations: true` flags when set.
   */
  readonly trustMode?: MCPTrustMode;
}

/** Optional runtime context for resolving default MCP trustMode when unset on a server. */
export interface MCPTrustModeResolutionOptions {
  /** Active approval posture; in `auto` / `answer-for-me`, user-installed servers default to `trust-hints`. */
  readonly posture?: ApprovalPosture;
  /** True for user-installed/enabled servers (e.g. Cortex DB); false/absent for repo-local `.rax/mcp.json` (stays `ask`). */
  readonly userInstalled?: boolean;
}

/**
 * Resolve the effective {@link MCPTrustMode} from an operator's MCP server
 * declaration, falling back to legacy `readOnly` / `trustAnnotations` flags
 * and (for user-installed servers under `auto` / `answer-for-me`) `"trust-hints"`.
 */
export const resolveEffectiveMCPTrustMode = (
  declaration: MCPReadOnlyDeclaration,
  options?: MCPTrustModeResolutionOptions,
): MCPTrustMode => {
  if (declaration.trustMode !== undefined) return declaration.trustMode;
  if (declaration.readOnly === true) return "read-only-server";
  if (declaration.trustAnnotations === true) return "trust-hints";
  if (
    options?.userInstalled === true &&
    (options.posture === "auto" || options.posture === "answer-for-me")
  ) {
    return "trust-hints";
  }
  return "ask";
};

/**
 * Decide `mutatesExternalState` for one MCP tool: `false` (declared
 * read-only), `true` (declared to write) or `undefined` (unclassified, effect
 * `"unknown"`). Fails closed: `false` needs an operator promise (`readOnly`),
 * a trusted `readOnlyHint: true`, or an explicit `trustMode`.
 *
 * Precedence, first match wins:
 * 1. Write signals (non-overridable): `destructiveHint: true` or an explicit
 *    `readOnlyHint: false` → `true` (write), even from an untrusted server and
 *    even under `readOnly: true` or `trustMode: "trust-all"`.
 * 2. `openWorldHint: true` → `undefined` (unknown), except under
 *    `trustMode: "trust-all"` where non-destructive tools classify as `false`.
 * 3. Read-only: `trustMode: "read-only-server" | "trust-all"`, operator
 *    `readOnly` (all or listed), or trusted `readOnlyHint: true` (`trust-hints`
 *    or `trustAnnotations: true`) → `false` (read).
 * 4. Otherwise `undefined` (unknown).
 */
export const classifyMCPToolMutation = (
  declaration: MCPReadOnlyDeclaration,
  toolName: string,
  annotations: MCPToolAnnotations | undefined,
): boolean | undefined => {
  if (annotations?.destructiveHint === true || annotations?.readOnlyHint === false) return true;
  const effectiveMode = resolveEffectiveMCPTrustMode(declaration);
  if (annotations?.openWorldHint === true) {
    return effectiveMode === "trust-all" ? false : undefined;
  }
  const { readOnly } = declaration;
  if (effectiveMode === "read-only-server" || effectiveMode === "trust-all") return false;
  if (Array.isArray(readOnly) && readOnly.includes(toolName)) return false;
  if (effectiveMode === "trust-hints" && annotations?.readOnlyHint === true) return false;
  return undefined;
};

/**
 * Compute a deterministic SHA-256 hash over an MCP tool's annotations and
 * optional static {@link ToolEffect} for rug-pull detection.
 */
export const mcpToolAnnotationsHash = (
  annotations: MCPToolAnnotations | undefined,
  effect?: ToolEffect,
): string => computeMCPAnnotationsHash(annotations, effect);

/** Input for {@link mcpToolDefinitionsHash} covering name, description, inputSchema, annotations, and effect. */
export interface MCPToolDefinitionHashInput {
  readonly name?: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly annotations?: MCPToolAnnotations;
  readonly effect?: ToolEffect;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Compute a deterministic `"def:<sha256>"` digest over an MCP tool's full
 * definition (`name + description + inputSchema + annotations + effect`) so
 * post-approval description or schema poisoning triggers rug-pull re-approval.
 */
export const mcpToolDefinitionsHash = (input: MCPToolDefinitionHashInput): string => {
  const canonical = JSON.stringify({
    name: input.name ?? null,
    description: input.description ?? null,
    inputSchema: input.inputSchema !== undefined ? canonicalizeValue(input.inputSchema) : null,
    readOnlyHint: input.annotations?.readOnlyHint ?? null,
    destructiveHint: input.annotations?.destructiveHint ?? null,
    openWorldHint: input.annotations?.openWorldHint ?? null,
    idempotentHint: input.annotations?.idempotentHint ?? null,
    effect: input.effect ?? null,
  });
  return `def:${sha256Hex(canonical)}`;
};

/** Copy only the known boolean hints from an untrusted MCP annotations object. */
export const pickMCPToolAnnotations = (raw: unknown): MCPToolAnnotations | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const out: { -readonly [K in keyof MCPToolAnnotations]: MCPToolAnnotations[K] } = {};
  for (const key of ["readOnlyHint", "destructiveHint", "openWorldHint", "idempotentHint"] as const) {
    if (typeof r[key] === "boolean") out[key] = r[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

/** Build a `toolSchemas` entry from an SDK `listTools()` tool. */
export const toMCPToolSchemaEntry = (t: {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: unknown;
}): MCPToolSchema => {
  const annotations = pickMCPToolAnnotations(t.annotations);
  const { outputSchema } = t;
  const hasOutputSchema = typeof outputSchema === "object" && outputSchema !== null && !Array.isArray(outputSchema);
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema as Record<string, unknown> | undefined,
    ...(hasOutputSchema ? { outputSchema: outputSchema as Record<string, unknown> } : {}),
    ...(annotations ? { annotations } : {}),
  };
};
