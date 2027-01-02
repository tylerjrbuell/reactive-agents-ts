/**
 * Tool access and charter for delegated children, wired into the spawn path.
 *
 * The pure rules live in `@reactive-agents/tools` (`filterToolsByAccess`,
 * `buildSubAgentCharter`); this module decides how the runtime applies them:
 *
 *  - Access is `"inherit"` (default: the child keeps what it was offered) or
 *    `"read-only"` (only tools positively declared read-only). The developer
 *    default is `.withDynamicSubAgents({ tools: { access } })`; a spawn call's
 *    `access` can only tighten it, never loosen.
 *  - The filter is a {@link ToolGate} on tool names, so it narrows every tool
 *    source one way: built-ins, proxied parent MCP and custom tools, per-spawn
 *    `tools`. Kernel meta-tools and delegation tools always pass; a tool with
 *    no known definition is excluded (fails closed).
 *  - The child's system prompt opens with the charter (it is a delegate, what
 *    it holds, where its answer goes), then the parent-context block.
 */
import { META_TOOLS } from "@reactive-agents/core";
import {
  buildParentContextPrefix,
  buildSubAgentCharter,
  builtinTools,
  composeSubAgentDirectivePrompt,
  filterToolsByAccess,
  isReadOnlyMCPTool,
  type ParentContext,
  type SubAgentCharterInput,
  type SubAgentToolAccess,
  type ToolDefinition,
} from "@reactive-agents/tools";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";
import { checkRequestedTools, type ToolGate } from "./sub-agent-delegation-policy.js";

export type { SubAgentToolAccess };

/** The `access` key a sub-agent config carries (`tools.access`, `agent.access`). */
export interface SubAgentAccessField {
  /** `"read-only"`: the child keeps only tools declared read-only. Default `"inherit"`. */
  readonly access?: SubAgentToolAccess;
}

export type AccessDef = {
  readonly name: string;
  readonly source?: ToolDefinition["source"];
  readonly annotations?: ToolDefinition["annotations"];
  readonly destructive?: boolean;
  readonly mutatesExternalState?: boolean;
  readonly requiresApproval?: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * True when a tool definition is permitted under `"read-only"` sub-agent access.
 * Uses {@link isReadOnlyMCPTool} for MCP tools and {@link filterToolsByAccess}
 * for built-ins/custom tools. Fails closed on unknown/mutating/destructive tools.
 */
export const isReadOnlyAccessDef = (def: AccessDef): boolean => {
  if (META_TOOLS.has(def.name) || DELEGATION_TOOL_NAMES.has(def.name)) return true;
  const isMcp = def.source === "mcp" || def.name.includes("/");
  if (isMcp) {
    return isReadOnlyMCPTool({
      name: def.name,
      annotations: def.annotations,
      destructive: def.destructive,
      mutatesExternalState: def.mutatesExternalState,
      requiresApproval: def.requiresApproval,
    });
  }
  return filterToolsByAccess([{ ...def, requiresApproval: def.requiresApproval ?? false }], "read-only").length > 0;
};

/**
 * Compute the effective `ToolDefinition` registered in a child's `ToolService`
 * when proxying a parent tool.
 *
 * Under `access === "read-only"`, an MCP tool already verified as read-only by
 * {@link isReadOnlyAccessDef} is stamped with `mutatesExternalState: false` and
 * `requiresApproval: false` (preserving `annotations`) so the child's
 * `ToolPolicyGate` classifies `toolEffect` as `"read"` rather than `"unknown"`.
 * Tools that fail `isReadOnlyAccessDef` (unannotated, `readOnlyHint: false`,
 * `destructiveHint: true`, contradictory hints, or `requiresApproval: true`)
 * are NEVER promoted.
 */
export const effectiveProxiedToolDef = <T extends ToolDefinition>(
  toolDef: T,
  access: SubAgentToolAccess,
): T => {
  const isMcp = toolDef.source === "mcp" || toolDef.name.includes("/");
  if (access === "read-only" && isMcp && isReadOnlyAccessDef(toolDef)) {
    return {
      ...toolDef,
      mutatesExternalState: false,
      requiresApproval: false,
    };
  }
  return toolDef;
};

/** A model- or file-supplied value as an access level; anything else is ignored. */
export const parseAccess = (raw: unknown): SubAgentToolAccess | undefined =>
  raw === "read-only" || raw === "inherit" ? raw : undefined;

/** The stricter of the developer default and a spawn call's request: read-only wins, never loosened. */
export const tightenAccess = (
  policy: SubAgentToolAccess | undefined,
  requested: SubAgentToolAccess | undefined,
): SubAgentToolAccess => (policy === "read-only" || requested === "read-only" ? "read-only" : "inherit");

const builtinDefs: ReadonlyArray<AccessDef> = builtinTools.map((t) => t.definition);

/**
 * The gate for an access level; `undefined` for `"inherit"` (restricts nothing,
 * so the default path is untouched). `defs` are the parent's listed tools; the
 * built-in definitions back them up, a listed definition wins by name.
 */
export const accessGate = (
  access: SubAgentToolAccess,
  defs: ReadonlyArray<AccessDef> = [],
): ToolGate | undefined => {
  if (access !== "read-only") return undefined;
  const byName = new Map<string, AccessDef>([...builtinDefs, ...defs].map((d) => [d.name, d]));
  const keep = new Set<string>();
  for (const d of byName.values()) {
    if (isReadOnlyAccessDef(d)) keep.add(d.name);
  }
  return (name) => META_TOOLS.has(name) || DELEGATION_TOOL_NAMES.has(name) || keep.has(name);
};

/** Result of admitting policy-eligible MCP tools and rewriting a `load_mcp_server` response. */
export interface LoadMcpServerRewriteResult<T extends AccessDef = AccessDef> {
  readonly rewrittenResult: unknown;
  readonly admittedDefs: readonly T[];
  readonly admittedTools: readonly string[];
  readonly blockedTools: readonly string[];
}

/**
 * Filter newly-listed or already-loaded MCP tools for a sub-agent after a
 * `load_mcp_server` call and rewrite the returned payload so it reports ONLY
 * the tools actually admitted into the child's `ToolService`. When 0 tools are
 * permitted, sets `loaded: false`, `admittedCount: 0`, and includes `blockedTools`.
 */
export const rewriteLoadMcpServerResult = <T extends AccessDef>(
  rawResult: unknown,
  args: Record<string, unknown>,
  listedTools: readonly T[],
  permitsDef: (def: AccessDef) => boolean,
): LoadMcpServerRewriteResult<T> => {
  const mcpListed = listedTools.filter((d) => d.source === "mcp" || d.name.includes("/"));
  const admittedDefs = mcpListed.filter((d) => permitsDef(d));

  const hasEnvelope = isRecord(rawResult) && "result" in rawResult;
  if (hasEnvelope && rawResult.success === false) {
    return { rewrittenResult: rawResult, admittedDefs: [], admittedTools: [], blockedTools: [] };
  }
  const inner = hasEnvelope ? rawResult.result : rawResult;
  let payload: Record<string, unknown> | undefined;
  let wasString = false;
  if (typeof inner === "string") {
    try {
      const parsed: unknown = JSON.parse(inner);
      if (isRecord(parsed)) {
        payload = parsed;
        wasString = true;
      }
    } catch {
      payload = undefined;
    }
  } else if (isRecord(inner)) {
    payload = inner;
  }

  if (payload === undefined || payload.loaded === false) {
    return { rewrittenResult: rawResult, admittedDefs, admittedTools: [], blockedTools: [] };
  }

  const targetServer =
    (typeof payload.name === "string" && payload.name.trim().length > 0 ? payload.name.trim() : undefined) ??
    (typeof args.server === "string" && args.server.trim().length > 0 ? args.server.trim() : undefined) ??
    (typeof args.name === "string" && args.name.trim().length > 0 ? args.name.trim() : undefined);

  const serverPrefix = targetServer !== undefined ? `${targetServer.toLowerCase()}/` : undefined;
  const serverDefs =
    serverPrefix !== undefined
      ? mcpListed.filter((d) => d.name.toLowerCase().startsWith(serverPrefix))
      : mcpListed;

  const admittedTools: string[] = [];
  const blockedTools: string[] = [];
  if (serverDefs.length > 0) {
    for (const d of serverDefs) {
      if (permitsDef(d)) admittedTools.push(d.name);
      else blockedTools.push(d.name);
    }
  } else if (Array.isArray(payload.sampleTools)) {
    for (const rawName of payload.sampleTools) {
      if (typeof rawName !== "string" || rawName.trim().length === 0) continue;
      if (permitsDef({ name: rawName, source: "mcp" })) admittedTools.push(rawName);
      else blockedTools.push(rawName);
    }
  }

  const serverLabel = targetServer ?? "requested server";
  const admittedSet = new Set(admittedTools);
  const nextPayload: Record<string, unknown> =
    admittedTools.length === 0
      ? {
          ...payload,
          loaded: false,
          admittedTools: [],
          admittedCount: 0,
          toolCount: 0,
          sampleTools: [],
          ...(blockedTools.length > 0 ? { blockedTools, blockedCount: blockedTools.length } : {}),
          message:
            blockedTools.length > 0
              ? `MCP server "${serverLabel}" has 0 tools permitted for this sub-agent (${blockedTools.length} blocked by tool policy/read-only access: ${blockedTools.slice(0, 8).join(", ")}).`
              : `MCP server "${serverLabel}" has 0 tools permitted for this sub-agent.`,
        }
      : {
          ...payload,
          loaded: true,
          admittedTools,
          admittedCount: admittedTools.length,
          toolCount: admittedTools.length,
          sampleTools: admittedTools,
          ...(blockedTools.length > 0 ? { blockedTools, blockedCount: blockedTools.length } : {}),
          message:
            blockedTools.length > 0
              ? `MCP server "${serverLabel}" admitted ${admittedTools.length} permitted tool(s): ${admittedTools.join(", ")} (${blockedTools.length} blocked by tool policy/read-only access).`
              : `MCP server "${serverLabel}" admitted ${admittedTools.length} tool(s): ${admittedTools.join(", ")}.`,
        };

  if (admittedTools.length === 0) {
    delete nextPayload.tools;
  } else if (Array.isArray(payload.tools)) {
    nextPayload.tools = payload.tools.filter((entry) => {
      const n =
        typeof entry === "string"
          ? entry
          : isRecord(entry) && typeof entry.name === "string"
            ? entry.name
            : "";
      return admittedSet.has(n) || (targetServer !== undefined && admittedSet.has(`${targetServer}/${n}`));
    });
  }

  const encoded = wasString ? JSON.stringify(nextPayload) : nextPayload;
  const rewrittenResult = hasEnvelope ? { ...rawResult, result: encoded } : encoded;
  return { rewrittenResult, admittedDefs, admittedTools, blockedTools };
};

/** Both gates at once; `undefined` when neither restricts. */
export const allOf = (a: ToolGate | undefined, b: ToolGate | undefined): ToolGate | undefined =>
  a === undefined ? b : b === undefined ? a : (name) => a(name) && b(name);

/** The outcome of narrowing a spawn call's requested `tools`. */
export interface NarrowedTools {
  readonly granted: readonly string[];
  /** Text for the parent's model naming what was dropped and why. */
  readonly note?: string;
}

/**
 * Narrow requested tool names by the developer policy gate, then by the access
 * gate. Each step names what it dropped, so the parent's model learns why.
 */
export const narrowRequestedTools = (
  requested: readonly string[],
  policy: ToolGate | undefined,
  access: ToolGate | undefined,
): NarrowedTools => {
  const byPolicy = checkRequestedTools(requested, policy);
  const kept = access === undefined ? byPolicy.granted : byPolicy.granted.filter(access);
  const dropped = byPolicy.granted.filter((n) => !kept.includes(n));
  const accessNote =
    dropped.length === 0
      ? undefined
      : `Read-only sub-agent: not given ${dropped.join(", ")} (not declared read-only).` +
        (kept.length === 0 ? " None of the requested tools can be used; the sub-agent was not started." : "");
  return { granted: kept, note: [byPolicy.note, accessNote].filter((n) => n !== undefined).join(" ") || undefined };
};

/**
 * A fixed allowlist (`.withAgentTool` child) under an access level. A read-only
 * level that empties the list turns tools off: an empty allowlist would mean
 * "unrestricted". `dropped` names what the level removed.
 *
 * No fixed allowlist (`allowed` undefined) means the child holds its whole tool
 * universe, so a read-only level gates `universe` (the child's real tools)
 * instead of leaving it unrestricted. Without a `universe` it passes through.
 */
export const narrowAllowedByAccess = (
  allowed: readonly string[] | undefined,
  access: SubAgentToolAccess,
  universe?: Iterable<string>,
): { readonly allowed: readonly string[] | undefined; readonly toolsOff: boolean; readonly dropped: readonly string[] } => {
  const gate = accessGate(access);
  if (gate === undefined) return { allowed, toolsOff: false, dropped: [] };
  if (allowed === undefined) {
    if (universe === undefined) return { allowed, toolsOff: false, dropped: [] };
    const all = [...universe];
    const kept = all.filter(gate);
    return { allowed: kept, toolsOff: kept.length === 0, dropped: all.filter((n) => !kept.includes(n)) };
  }
  const kept = allowed.filter(gate);
  return { allowed: kept, toolsOff: kept.length === 0, dropped: allowed.filter((n) => !kept.includes(n)) };
};

/** The parent task is cut to this length, as in `buildParentContextPrefix`. */
const PARENT_TASK_CHARS = 200;

/** Inputs to {@link composeCharterPrompt}. */
export interface CharterPromptInput extends Omit<SubAgentCharterInput, "parentTask"> {
  /** The sub-agent config's own system prompt, appended last. */
  readonly configSystemPrompt?: string;
  readonly parentCtx?: ParentContext;
  /**
   * `true` (`.withDynamicSubAgents({ charter: true })`): the charter. Absent
   * or `false`: the pre-charter prompt, byte-identical (`SUB_AGENT_DIRECTIVE`,
   * parent-context block, config prompt). Opt-in: the ablation rejected the
   * charter as default-on (haiku -45pp, wiki/Experiments/2026-12-08-subagent-charter-ablation.md).
   */
  readonly charter?: boolean;
}

/**
 * The child's system prompt: charter, parent-context block, then the config's
 * own prompt. Replaces the bare directive; the `FINAL ANSWER:` protocol stays
 * inside the charter. The parent task is the parent context's task
 * description cut to the same 200 chars as the parent-context block; a
 * missing one reads as not stated.
 */
export const composeCharterPrompt = (input: CharterPromptInput): string =>
  input.charter !== true
    ? composeSubAgentDirectivePrompt(input.configSystemPrompt, input.parentCtx)
    : [
        buildSubAgentCharter({
          ...input,
          parentTask: input.parentCtx?.taskDescription?.slice(0, PARENT_TASK_CHARS) || "(not stated)",
        }),
        buildParentContextPrefix(input.parentCtx),
        input.configSystemPrompt ?? "",
      ]
        .filter((p) => p.length > 0)
        .join("\n\n");
