/**
 * Single shared 3-mode Tool Posture contract (`auto` | `read-only` | `explicit`)
 * reused across Cortex Chat and Autonomics.
 *
 * Visibility is separated from authority:
 * - `auto`: exposes all safe registered tools, enabled MCP servers, and bundled
 *   skills through progressive disclosure (`disclosure: "discover"` — compact
 *   name-only index via `discover-tools`, never dumping full schemas up front).
 *   Mutating tools hit fail-closed `ToolPolicyGate` (`require-approval`) and
 *   `approvalPolicy`.
 * - `read-only`: exposes all read/search/inspect tools and skills through the
 *   same compact catalog; all mutating tools are denied fail-closed by
 *   `ToolPolicyGate` with clear, non-looping feedback.
 * - `explicit`: preserves today's exact checked tool allowlist and configured
 *   `approvalPolicy`.
 */
import { Schema } from "effect";
import type { BotHomeAutonomy, MCPServerConfig, PolicyOptions } from "@reactive-agents/runtime";
import type { ToolPolicyRule } from "@reactive-agents/tools";
import { effectiveApprovalPolicy, type CortexApprovalPolicy } from "./approval-policy.js";
import { approvalRequiredToolNames, buildToolCatalog } from "./tool-catalog.js";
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

/** Exact built-in mutating tool names that always require gating or denial. */
export const MUTATING_BUILTIN_TOOLS = [
  "file-write",
  "file-edit",
  "file-delete",
  "shell-execute",
  "code-execute",
  "docker-execute",
  "http-post",
  "http-put",
  "http-patch",
  "http-delete",
  "spawn-agent",
  "spawn-agents",
] as const;

/** Wildcard patterns for mutating MCP/custom/plugin tools (matched by `ToolPolicyGate`). */
export const MUTATING_TOOL_PATTERNS = [
  "delete_*",
  "delete-*",
  "*_delete*",
  "*-delete*",
  "*__delete*",
  "*/delete*",
  "write_*",
  "write-*",
  "*__write*",
  "*/write*",
  "edit_*",
  "edit-*",
  "*__edit*",
  "*/edit*",
  "remove_*",
  "remove-*",
  "*__remove*",
  "*/remove*",
  "create_*",
  "create-*",
  "*__create*",
  "*/create*",
  "update_*",
  "update-*",
  "*__update*",
  "*/update*",
  "patch_*",
  "patch-*",
  "*__patch*",
  "*/patch*",
  "put_*",
  "put-*",
  "*__put*",
  "*/put*",
  "post_*",
  "post-*",
  "*__post*",
  "*/post*",
  "exec_*",
  "exec-*",
  "*__exec*",
  "*/exec*",
  "run_command*",
  "run-command*",
  "run_autonomic*",
  "run-autonomic*",
  "upsert_*",
  "upsert-*",
  "*__upsert*",
  "*/upsert*",
  "toggle_*",
  "toggle-*",
  "*__toggle*",
  "*/toggle*",
  "delegate_*",
  "delegate-*",
  "*__delegate*",
  "*/delegate*",
  "spawn_*",
  "spawn-*",
  "*__spawn*",
  "*/spawn*",
  "message_*",
  "message-*",
  "*__message*",
  "*/message*",
  "stop_*",
  "stop-*",
  "*__stop*",
  "*/stop*",
  "clear_*",
  "clear-*",
  "*__clear*",
  "*/clear*",
  "pin_*",
  "pin-*",
  "*__pin*",
  "*/pin*",
  "tidy_*",
  "tidy-*",
  "*__tidy*",
  "*/tidy*",
  "drop_*",
  "drop-*",
  "destroy_*",
  "destroy-*",
] as const;

const MUTATING_TOKEN_RE =
  /(^|[/_:-])(delete|remove|write|edit|create|update|patch|put|post|exec|execute|destroy|drop|shell|bash|run-command|run_command|run-autonomic|run_autonomic|upsert|toggle|delegate|spawn|message|stop|clear|pin|tidy)([/_:-]|$)/i;

const READ_ONLY_DENY_REASON =
  "Denied by read-only tool posture: mutating tools are disabled for this session. Do not retry this tool; proceed with read/search/inspect tools or ask the user to switch posture.";

const AUTO_APPROVAL_REASON =
  "Approval required by auto tool posture before executing a mutating tool.";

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

/** Whether a tool name represents a mutating/destructive action. */
export function isMutatingToolName(name: string, requiresApproval?: boolean): boolean {
  if (requiresApproval === true) return true;
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (trimmed === "discover-tools" || trimmed === "activate-skill" || trimmed === "final-answer") {
    return false;
  }
  return MUTATING_TOKEN_RE.test(trimmed);
}

/**
 * Build the fail-closed `ToolPolicyGate` {@link PolicyOptions} for a posture.
 * Returns `undefined` for `"explicit"` so today's exact `approvalPolicy` path
 * runs untouched.
 */
export function buildToolPosturePolicy(posture: ToolPosture): PolicyOptions | undefined {
  if (posture === "explicit") return undefined;

  const action = posture === "read-only" ? "deny" : "require-approval";
  const reason = posture === "read-only" ? READ_ONLY_DENY_REASON : AUTO_APPROVAL_REASON;
  const rule: ToolPolicyRule = { action, reason };

  const rules: Record<string, ToolPolicyRule> = {};
  const required = approvalRequiredToolNames();
  for (const name of new Set([...MUTATING_BUILTIN_TOOLS, ...required])) {
    rules[name] = rule;
  }
  for (const pattern of MUTATING_TOOL_PATTERNS) {
    rules[pattern] = rule;
  }

  // Cortex's own host orchestration tools are already gated by `/agent` /
  // `agentControl` confirmation flows; exact allow rules prevent wildcard
  // `create_*`/`update_*`/`delete_*` from double-gating them in `auto` mode.
  // Desk pack read-only tools are allowed directly; mutating/side-effecting
  // desk pack tools remain fail-closed (`require-approval`).
  if (posture === "auto") {
    for (const hostTool of [
      "list_autonomics",
      "create_autonomic",
      "update_autonomic",
      "simulate_autonomic_trigger",
      "run_autonomic_now",
      "delete_autonomic",
      "list_fleet_bots",
      "get_bot_team",
      "load_mcp_server",
      "list_runs",
      "get_run_summary",
      "list_inbox_items",
      "list_mcp_servers",
      "get_cortex_settings_summary",
      "get_model_calibration",
      "update_cortex_preference",
    ]) {
      rules[hostTool] = { action: "allow" };
    }
    for (const gatedDeskTool of [
      "cancel_run",
      "rerun_run",
      "delete_run",
      "resolve_decision_gate",
      "set_mcp_server_enabled",
      "test_mcp_server",
      "delete_mcp_server",
      "update_budget_limit",
      "update_bot_team",
    ]) {
      rules[gatedDeskTool] = { action: "require-approval", reason: AUTO_APPROVAL_REASON };
    }
  }

  return {
    tools: {
      defaultAction: "allow",
      rules,
    },
  };
}

/**
 * Map a {@link ToolPosture} to a `BotHomeAutonomy` block for Autonomics.
 */
export function autonomicAutonomyForPosture(posture: ToolPosture): BotHomeAutonomy {
  if (posture === "auto") {
    return {
      defaultAction: "allow",
      tools: {
        requireApproval: [...MUTATING_BUILTIN_TOOLS],
      },
    };
  }
  if (posture === "read-only") {
    return {
      defaultAction: "allow",
      tools: {
        deny: [...MUTATING_BUILTIN_TOOLS],
      },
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
 *
 * Reused by both Chat (`chatPostureParams`) and headless Autonomics/Gateway
 * runs (`gateway-process-manager.ts`). In `auto` / `read-only` mode, MCP
 * servers are loaded lazily: only server IDs explicitly listed in
 * `agentConfig.mcpServerIds` or `options.activeMcpServerIds` are resolved into
 * `mcpConfigs` and promoted into `mergedTools`.
 */
export function resolveToolPostureBundle(
  agentConfig: Readonly<Record<string, unknown>>,
  db: ToolCatalogDb,
  options?: ResolveToolPostureOptions,
): ToolPostureBundle {
  const posture = resolveToolPosture(agentConfig);
  const approvalSet = new Set(approvalRequiredToolNames());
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
    if (posture === "read-only" && isMutatingToolName(entry.name, approvalSet.has(entry.name))) {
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
    // Orchestrator bots surface worker & subagent tools immediately instead of hiding them behind discover-tools.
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
  const approvalSet = new Set(approvalRequiredToolNames());
  const reachable = catalog.filter((entry) => entry.kind !== "meta" && entry.disabled !== true);
  let readOnlyTools = 0;
  let mutatingTools = 0;
  let mcpTools = 0;

  for (const entry of reachable) {
    if (entry.kind === "mcp") mcpTools += 1;
    if (isMutatingToolName(entry.name, approvalSet.has(entry.name))) {
      mutatingTools += 1;
    } else {
      readOnlyTools += 1;
    }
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
