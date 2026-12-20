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
import type { BotHomeAutonomy, PolicyOptions } from "@reactive-agents/runtime";
import type { ToolPolicyRule } from "@reactive-agents/tools";
import { approvalRequiredToolNames, buildToolCatalog } from "./tool-catalog.js";
import { listMcpServers } from "../db/mcp-queries.js";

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
  "drop_*",
  "drop-*",
  "destroy_*",
  "destroy-*",
] as const;

const MUTATING_TOKEN_RE =
  /(^|[/_:-])(delete|remove|write|edit|create|update|patch|put|post|exec|execute|destroy|drop|shell|bash|run-command|run_command)([/_:-]|$)/i;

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
