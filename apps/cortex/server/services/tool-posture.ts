/**
 * Single shared 3-mode Tool Posture contract (`auto` | `read-only` | `explicit`)
 * reused across Cortex Chat and Autonomics, driven by the 4-row `ToolEffect`
 * posture table (`read` | `write` | `destructive` | `unknown`) from
 * `@reactive-agents/tools` — zero tool-name globs or regex guessing.
 *
 * - `read-only`: `read = allow`; `write`, `destructive`, `unknown` = `deny` (fail-closed).
 * - `auto`: `read = allow`; `write`, `destructive`, `unknown` = `require-approval`
 *   (F8a fail-closed for unannotated MCP tools; preserves file-write approval
 *   boundary; `shell-execute` is NOT added to `auto` here).
 * - `explicit`: per explicit user/session config, with `destructive = require-approval`.
 */
import { Schema } from "effect";
import type { BotHomeAutonomy, MCPServerConfig, PolicyOptions } from "@reactive-agents/runtime";
import {
  builtinTools,
  shellExecuteTool,
  toolEffect,
  type ToolEffect,
  type ToolPolicyRule,
} from "@reactive-agents/tools";
import { effectiveApprovalPolicy, type CortexApprovalPolicy } from "./approval-policy.js";
import { buildToolCatalog } from "./tool-catalog.js";
import { getEnabledMcpConfigsByIds, listMcpServers } from "../db/mcp-queries.js";
import { LOAD_MCP_SERVER_TOOL_NAME } from "./mcp-lazy-loader.js";

/** Effect Schema for the 3-mode Cortex Tool Posture. */
export const ToolPostureSchema = Schema.Literal("auto", "read-only", "explicit");

/** Supported Tool Posture modes across Cortex Chat and Autonomics. */
export type ToolPosture = Schema.Schema.Type<typeof ToolPostureSchema>;

/** Summary of live reachable tools in Cortex's catalog. */
export interface ToolCatalogSummary {
  readonly reachableTools: number;
  readonly readOnlyTools: number;
  readonly mutatingTools: number;
  readonly mcpServers: number;
  readonly mcpTools: number;
  readonly mcpServersAvailable?: number;
  readonly mcpToolsCached?: number;
  readonly mcpServersConnected?: number;
  readonly mcpToolsActive?: number;
  readonly skills: number;
  readonly disclosure: "discover";
}

const READ_ONLY_DENY_REASON =
  "Denied by read-only tool posture: non-read tools are disabled for this session. Do not retry this tool; proceed with read/search/inspect tools or ask the user to switch posture.";

const AUTO_APPROVAL_REASON =
  "Approval required by auto tool posture before executing a non-read or unannotated tool.";

const EXPLICIT_DESTRUCTIVE_REASON =
  "Approval required before executing a destructive tool.";

/**
 * The 4-row `ToolEffect` posture table (`read` | `write` | `destructive` | `unknown`).
 * Single source of truth consumed by `ToolPolicyGate` (`ToolPolicyConfig.effects`).
 */
export const TOOL_POSTURE_EFFECTS: Readonly<
  Record<ToolPosture, Partial<Readonly<Record<ToolEffect, ToolPolicyRule>>>>
> = {
  "read-only": {
    read: { action: "allow" },
    write: { action: "deny", reason: READ_ONLY_DENY_REASON },
    destructive: { action: "deny", reason: READ_ONLY_DENY_REASON },
    unknown: { action: "deny", reason: READ_ONLY_DENY_REASON },
  },
  auto: {
    read: { action: "allow" },
    write: { action: "allow" },
    destructive: { action: "require-approval", reason: AUTO_APPROVAL_REASON },
    unknown: { action: "require-approval", reason: AUTO_APPROVAL_REASON },
  },
  explicit: {
    destructive: { action: "require-approval", reason: EXPLICIT_DESTRUCTIVE_REASON },
  },
};

const NON_EMPTY_ARRAY = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** Parse an untrusted value into a valid {@link ToolPosture}, or `undefined`. */
export function parseToolPosture(raw: unknown): ToolPosture | undefined {
  return raw === "auto" || raw === "read-only" || raw === "explicit" ? raw : undefined;
}

/**
 * Resolve the effective posture of a stored config record.
 * Existing saved records without `toolPosture` gracefully resolve to `"explicit"`
 * so backwards compatibility is preserved verbatim.
 */
export function resolveToolPosture(cfg: Readonly<Record<string, unknown>>): ToolPosture {
  return parseToolPosture(cfg.toolPosture) ?? "explicit";
}

/**
 * Apply the new `"auto"` default for **new** Cortex chat sessions unless the
 * caller already set `toolPosture` or passed legacy explicit tool selections
 * (`enableTools: false`, non-empty `tools`, `mcpServerIds`, `terminalTools: true`).
 */
export function applyDefaultChatPosture(
  cfg: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (parseToolPosture(cfg.toolPosture) !== undefined) return { ...cfg };
  const hasLegacyExplicit =
    cfg.enableTools === false ||
    NON_EMPTY_ARRAY(cfg.tools) ||
    NON_EMPTY_ARRAY(cfg.mcpServerIds) ||
    NON_EMPTY_ARRAY(cfg.agentTools) ||
    cfg.terminalTools === true ||
    (typeof cfg.additionalToolNames === "string" && cfg.additionalToolNames.trim() !== "");
  return { ...cfg, toolPosture: hasLegacyExplicit ? "explicit" : "auto" };
}

/**
 * Build the fail-closed `ToolPolicyGate` {@link PolicyOptions} for a posture
 * from {@link TOOL_POSTURE_EFFECTS}.
 */
export function buildToolPosturePolicy(posture: ToolPosture): PolicyOptions {
  if (posture === "read-only") {
    return {
      tools: {
        defaultAction: "deny",
        defaultReason: READ_ONLY_DENY_REASON,
        effects: TOOL_POSTURE_EFFECTS["read-only"],
      },
    };
  }
  if (posture === "auto") {
    return {
      tools: {
        defaultAction: "allow",
        // Preserve today's auto write-approval safety boundary for file writes;
        // other `requiresApproval: true` tools are gated by `ToolApprovalGate`.
        rules: {
          "file-write": { action: "require-approval", reason: AUTO_APPROVAL_REASON },
          "file-edit": { action: "require-approval", reason: AUTO_APPROVAL_REASON },
        },
        effects: TOOL_POSTURE_EFFECTS.auto,
      },
    };
  }
  return {
    tools: {
      defaultAction: "allow",
      effects: TOOL_POSTURE_EFFECTS.explicit,
    },
  };
}

/** Built-in tool names partitioned by their declared `ToolEffect` (single source of truth). */
function builtinNamesByReadEffect(): { readonly read: string[]; readonly nonRead: string[] } {
  const read: string[] = [];
  const nonRead: string[] = [];
  for (const def of [...builtinTools.map((t) => t.definition), shellExecuteTool]) {
    if (toolEffect(def) === "read") read.push(def.name);
    else nonRead.push(def.name);
  }
  return { read, nonRead };
}

/**
 * Map a {@link ToolPosture} to a `BotHomeAutonomy` block for Autonomics using
 * the same declared `ToolEffect` classification as {@link TOOL_POSTURE_EFFECTS}.
 */
export function autonomicAutonomyForPosture(posture: ToolPosture): BotHomeAutonomy {
  const { read, nonRead } = builtinNamesByReadEffect();
  if (posture === "auto") {
    return {
      defaultAction: "allow",
      tools: { requireApproval: nonRead },
    };
  }
  if (posture === "read-only") {
    return {
      defaultAction: "deny",
      tools: { allow: read, deny: nonRead },
    };
  }
  return {
    defaultAction: "deny",
    tools: {
      allow: ["file-read", "web-search", "http-get"],
      requireApproval: ["file-write", "file-edit"],
    },
  };
}

/** Infer a {@link ToolPosture} from a compiled Autonomic policy summary (backwards compat). */
export function postureFromAutonomicPolicy(
  summary: {
    readonly defaultAction: "allow" | "deny";
    readonly allowedTools: readonly string[];
    readonly deniedTools: readonly string[];
    readonly requireApprovalTools: readonly string[];
  } | null,
): ToolPosture {
  if (!summary) return "explicit";
  if (summary.defaultAction === "allow" && summary.requireApprovalTools.length > 0) return "auto";
  if (summary.deniedTools.length > 0 && summary.requireApprovalTools.length === 0) return "read-only";
  if (summary.requireApprovalTools.length > 0) return "explicit";
  return "read-only";
}

/** Options for resolving a {@link ToolPostureBundle} across Chat and headless Autonomics/Gateway runs. */
export interface ResolveToolPostureOptions {
  /** Extra MCP server IDs already connected on demand (e.g. via chat's `load_mcp_server`). */
  readonly activeMcpServerIds?: readonly string[] | undefined;
  /** True for headless gateway/autonomic runs (uses `block` approval mode and omits chat-only `load_mcp_server`). */
  readonly headless?: boolean | undefined;
  /** Whether to include chat's lazy `load_mcp_server` tool when enabled MCP servers exist (defaults to `!headless`). */
  readonly includeLazyMcpLoader?: boolean | undefined;
  /** For `explicit` posture, override whether tools are enabled (defaults to `true`). */
  readonly enableTools?: boolean | undefined;
}

/** Resolved tool posture bundle reused across Cortex Chat and headless Autonomics/Gateway runs. */
export interface ToolPostureBundle {
  readonly posture: ToolPosture;
  readonly mergedTools: string[];
  readonly mcpConfigs: MCPServerConfig[];
  readonly disclosure?: "discover" | "all" | undefined;
  readonly toolPolicy?: PolicyOptions | undefined;
  readonly approvalPolicy?: CortexApprovalPolicy | undefined;
}

/**
 * Single shared resolver for tool allowlist, enabled MCP configs, progressive
 * disclosure mode, fail-closed `ToolPolicyGate` policy, and `approvalPolicy`
 * derived from a config's resolved {@link ToolPosture}.
 */
export function resolveToolPostureBundle(
  agentConfig: Readonly<Record<string, unknown>>,
  db: ToolCatalogDb,
  options?: ResolveToolPostureOptions,
): ToolPostureBundle {
  const posture = resolveToolPosture(agentConfig);
  const headless = options?.headless === true;
  const includeLazyMcpLoader = options?.includeLazyMcpLoader ?? !headless;
  const requestedMcpIds = Array.isArray(agentConfig.mcpServerIds)
    ? (agentConfig.mcpServerIds as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];

  if (posture === "explicit") {
    const toolPick = Array.isArray(agentConfig.tools)
      ? (agentConfig.tools as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const enableTools = options?.enableTools ?? true;
    return {
      posture,
      mergedTools: toolPick,
      mcpConfigs: enableTools ? getEnabledMcpConfigsByIds(db, requestedMcpIds) : [],
      toolPolicy: enableTools ? buildToolPosturePolicy("explicit") : undefined,
      approvalPolicy: enableTools ? effectiveApprovalPolicy(agentConfig, { headless }) : undefined,
    };
  }

  const activeMcpSet = new Set<string>([
    ...requestedMcpIds,
    ...(options?.activeMcpServerIds ?? []).filter((id) => id.length > 0),
  ]);
  const mcpConfigs =
    activeMcpSet.size > 0 ? getEnabledMcpConfigsByIds(db, [...activeMcpSet]) : [];

  const catalog = buildToolCatalog(db).filter((entry) => entry.kind !== "meta" && entry.disabled !== true);
  const names = new Set<string>(["discover-tools", "activate-skill"]);
  let hasEnabledMcp = false;
  for (const entry of catalog) {
    if (entry.kind === "mcp") {
      hasEnabledMcp = true;
      if (!entry.serverId || !activeMcpSet.has(entry.serverId)) {
        continue;
      }
    }
    if (posture === "read-only" && entry.effect !== "read") {
      continue;
    }
    names.add(entry.name);
  }
  if (hasEnabledMcp && includeLazyMcpLoader) {
    names.add(LOAD_MCP_SERVER_TOOL_NAME);
  }

  const isOrchestrator =
    agentConfig.botRole === "orchestrator" || agentConfig.role === "orchestrator";

  return {
    posture,
    mergedTools: [...names],
    mcpConfigs,
    disclosure: isOrchestrator ? "all" : "discover",
    toolPolicy: buildToolPosturePolicy(posture),
    approvalPolicy: posture === "auto" ? effectiveApprovalPolicy(agentConfig, { headless }) : undefined,
  };
}

/** SQLite handle matching `buildToolCatalog` (avoids adding new `bun:sqlite` imports). */
export type ToolCatalogDb = Parameters<typeof buildToolCatalog>[0];

/** Compute live reachable tool counts from Cortex's SQLite catalog. */
export function buildToolCatalogSummary(
  db: ToolCatalogDb,
  skillCount = 0,
  connected?: { readonly servers: number; readonly tools: number },
): ToolCatalogSummary {
  const catalog = buildToolCatalog(db);
  const reachable = catalog.filter((entry) => entry.kind !== "meta" && entry.disabled !== true);
  let readOnlyTools = 0;
  let mutatingTools = 0;
  let mcpTools = 0;

  for (const entry of reachable) {
    if (entry.kind === "mcp") mcpTools += 1;
    if (entry.effect === "read") readOnlyTools += 1;
    else mutatingTools += 1;
  }

  const mcpServers = listMcpServers(db).filter((s) => s.enabled !== 0).length;
  const mcpServersConnected = connected?.servers ?? 0;
  const mcpToolsActive = connected?.tools ?? 0;

  return {
    reachableTools: reachable.length,
    readOnlyTools,
    mutatingTools,
    mcpServers,
    mcpTools,
    mcpServersAvailable: mcpServers,
    mcpToolsCached: mcpTools,
    mcpServersConnected,
    mcpToolsActive,
    skills: Math.max(0, skillCount),
    disclosure: "discover",
  };
}
