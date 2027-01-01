/**
 * Single shared Tool Posture contract (`read-only` | `require-approval` |
 * `edits-only` | `auto` | `answer-for-me`, plus legacy `explicit`) reused across
 * Cortex Chat, Settings, and Autonomics, driven by `resolvePosturePolicyConfig`
 * and `narrowApprovalPosture` from `@reactive-agents/tools` — zero tool-name globs.
 *
 * - `read-only`: `read = allow`; `write`, `destructive`, `unknown` = `deny` (fail-closed).
 * - `require-approval`: `read = allow`; `write`, `destructive`, `unknown` = `require-approval`.
 * - `edits-only`: `read = allow`, exact workspace `file-edit`/`file-write` = `allow`,
 *   all other `write`, `destructive`, `unknown` = `require-approval`.
 * - `auto`: `resolvePosturePolicyConfig("auto", { allowWorkspaceWrites: true })`: `read` and
 *   `write` = `allow`, `destructive` and `unknown` = `require-approval` (the run pauses for a person,
 *   it is never refused silently). The surface is the lean coding core with the classified shell
 *   (`posture-tool-surface.ts`), whose `allowlistMode` is `"classifier"`: no program allow-list.
 * - `answer-for-me`: the same policy and surface as `auto`; flags `posture: "answer-for-me"` on
 *   policy metadata for the judge.
 * - `explicit`: legacy per-session allowlist, with `destructive = require-approval`.
 */
import { Schema } from "effect";
import type { BotHomeAutonomy, MCPServerConfig, PolicyOptions } from "@reactive-agents/runtime";
import {
  APPROVAL_POSTURES,
  builtinTools,
  narrowApprovalPosture,
  resolveEffectiveMCPTrustMode,
  resolvePosturePolicyConfig,
  shellExecuteTool,
  toolEffect,
  type ApprovalPosture,
  type ToolEffect,
  type ToolPolicyRule,
} from "@reactive-agents/tools";
import { effectiveApprovalPolicy, type CortexApprovalPolicy } from "./approval-policy.js";
import { buildToolCatalog } from "./tool-catalog.js";
import { getEnabledMcpConfigsByIds, listMcpServers } from "../db/mcp-queries.js";
import { LOAD_MCP_SERVER_TOOL_NAME } from "./mcp-lazy-loader.js";
import {
  SHELL_TOOL_NAME,
  builtinFocusedUpFront,
  builtinOnSurface,
  hasExplicitDelegationConfig,
  isLongHorizonConfig,
  offersShell,
  shellIsReadOnly,
  surfacesToolsUpFront,
} from "./posture-tool-surface.js";

/** Re-export canonical SDK ApprovalPosture union and ordered list. */
export { APPROVAL_POSTURES, type ApprovalPosture };

/** Effect Schema for Cortex Tool Posture (5 canonical ApprovalPosture presets + legacy `explicit`). */
export const ToolPostureSchema = Schema.Literal(
  "read-only",
  "require-approval",
  "edits-only",
  "auto",
  "answer-for-me",
  "explicit",
);

/** Supported Tool Posture modes across Cortex Chat, Settings, and Autonomics. */
export type ToolPosture = Schema.Schema.Type<typeof ToolPostureSchema>;

const CANONICAL_POSTURE_SET: ReadonlySet<string> = new Set<string>(APPROVAL_POSTURES);

const TOOL_POSTURE_RANK: Readonly<Record<ToolPosture, number>> = {
  "read-only": 0,
  "require-approval": 1,
  "edits-only": 2,
  explicit: 2,
  auto: 3,
  "answer-for-me": 4,
};

/** Type guard for the 5 canonical SDK {@link ApprovalPosture} values. */
export function isCanonicalApprovalPosture(posture: ToolPosture): posture is ApprovalPosture {
  return CANONICAL_POSTURE_SET.has(posture);
}

/**
 * Monotonically narrow a child posture against its parent so a child can NEVER
 * widen its parent's permissions. Delegates directly to {@link narrowApprovalPosture}
 * from `@reactive-agents/tools` for canonical postures.
 */
export function narrowToolPosture(parent: ToolPosture, child: ToolPosture): ToolPosture {
  if (isCanonicalApprovalPosture(parent) && isCanonicalApprovalPosture(child)) {
    return narrowApprovalPosture(parent, child);
  }
  return TOOL_POSTURE_RANK[child] <= TOOL_POSTURE_RANK[parent] ? child : parent;
}

/** Return `true` iff `child` is at least as restrictive as `parent` (`child ⊆ parent`). */
export function isToolPostureNarrowerOrEqual(parent: ToolPosture, child: ToolPosture): boolean {
  if (isCanonicalApprovalPosture(parent) && isCanonicalApprovalPosture(child)) {
    return narrowApprovalPosture(parent, child) === child;
  }
  return TOOL_POSTURE_RANK[child] <= TOOL_POSTURE_RANK[parent];
}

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

const REQUIRE_APPROVAL_REASON =
  "Approval required by require-approval tool posture before executing a non-read or unannotated tool.";

const EDITS_ONLY_APPROVAL_REASON =
  "Approval required by edits-only tool posture before executing a non-edit write, destructive, or unannotated tool.";

const AUTO_APPROVAL_REASON =
  "Approval required by auto tool posture before executing a non-read or unannotated tool.";

const ANSWER_FOR_ME_APPROVAL_REASON =
  "Approval required by answer-for-me tool posture before executing a non-read or unannotated tool.";

const UNANNOTATED_MCP_APPROVAL_REASON =
  "Unannotated MCP tool — approve or enable 'Trust read-only hints' on the MCP server.";

const EXPLICIT_DESTRUCTIVE_REASON =
  "Approval required before executing a destructive tool.";

function withEffectReasons(
  effects: Partial<Readonly<Record<ToolEffect, ToolPolicyRule>>> | undefined,
  reason: string,
  unknownReason?: string,
): Partial<Readonly<Record<ToolEffect, ToolPolicyRule>>> {
  const out: Partial<Record<ToolEffect, ToolPolicyRule>> = {};
  if (!effects) return out;
  for (const effect of ["read", "write", "destructive", "unknown"] as const) {
    const rule = effects[effect];
    if (!rule) continue;
    if (rule.action === "allow") {
      out[effect] = rule;
    } else {
      out[effect] = { ...rule, reason: effect === "unknown" && unknownReason ? unknownReason : reason };
    }
  }
  return out;
}

/**
 * The 4-row `ToolEffect` posture table (`read` | `write` | `destructive` | `unknown`),
 * derived from `resolvePosturePolicyConfig` in `@reactive-agents/tools` for every
 * canonical posture (zero name globs).
 */
export const TOOL_POSTURE_EFFECTS: Readonly<
  Record<ToolPosture, Partial<Readonly<Record<ToolEffect, ToolPolicyRule>>>>
> = {
  "read-only": withEffectReasons(resolvePosturePolicyConfig("read-only").effects, READ_ONLY_DENY_REASON),
  "require-approval": withEffectReasons(
    resolvePosturePolicyConfig("require-approval").effects,
    REQUIRE_APPROVAL_REASON,
    UNANNOTATED_MCP_APPROVAL_REASON,
  ),
  "edits-only": withEffectReasons(
    resolvePosturePolicyConfig("edits-only").effects,
    EDITS_ONLY_APPROVAL_REASON,
    UNANNOTATED_MCP_APPROVAL_REASON,
  ),
  auto: withEffectReasons(
    resolvePosturePolicyConfig("auto", { allowWorkspaceWrites: true }).effects,
    AUTO_APPROVAL_REASON,
    UNANNOTATED_MCP_APPROVAL_REASON,
  ),
  "answer-for-me": withEffectReasons(
    resolvePosturePolicyConfig("answer-for-me", { allowWorkspaceWrites: true }).effects,
    ANSWER_FOR_ME_APPROVAL_REASON,
    UNANNOTATED_MCP_APPROVAL_REASON,
  ),
  explicit: {
    destructive: { action: "require-approval", reason: EXPLICIT_DESTRUCTIVE_REASON },
  },
};

const NON_EMPTY_ARRAY = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** Parse an untrusted value into a valid {@link ToolPosture}, or `undefined`. */
export function parseToolPosture(raw: unknown): ToolPosture | undefined {
  return raw === "read-only" ||
    raw === "require-approval" ||
    raw === "edits-only" ||
    raw === "auto" ||
    raw === "answer-for-me" ||
    raw === "explicit"
    ? raw
    : undefined;
}

/**
 * The framework run option that records a run's tool posture: spread it into the options of
 * `agent.run()`, `session.chat()`, `session.runStream()` or `agent.session()`. The harness then
 * stamps `run-started.config.builder.toolPosture`. Measurement only: Cortex still sets the real
 * approval policy through {@link buildToolPosturePolicy}. An unset or invalid value yields `{}`
 * (the run records no posture), so a desk run that chose none stays byte-identical.
 */
export function toolPostureRunOption(raw: unknown): { readonly toolPosture?: ToolPosture } {
  const toolPosture = parseToolPosture(raw);
  return toolPosture !== undefined ? { toolPosture } : {};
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
 * Apply the saved default posture (factory `"auto"`) for **new** Cortex chat sessions unless the
 * caller already set `toolPosture` or passed legacy explicit tool selections
 * (`enableTools: false`, non-empty `tools`, `mcpServerIds`, `terminalTools: true`).
 */
export function applyDefaultChatPosture(
  cfg: Readonly<Record<string, unknown>>,
  /** The saved Settings posture (`run-defaults.ts`); `auto` when the caller has none. */
  defaultPosture: ToolPosture = "auto",
): Record<string, unknown> {
  if (parseToolPosture(cfg.toolPosture) !== undefined) return { ...cfg };
  const hasLegacyExplicit =
    cfg.enableTools === false ||
    NON_EMPTY_ARRAY(cfg.tools) ||
    NON_EMPTY_ARRAY(cfg.mcpServerIds) ||
    NON_EMPTY_ARRAY(cfg.agentTools) ||
    cfg.terminalTools === true ||
    (typeof cfg.additionalToolNames === "string" && cfg.additionalToolNames.trim() !== "");
  return { ...cfg, toolPosture: hasLegacyExplicit ? "explicit" : defaultPosture };
}

/**
 * Build the fail-closed `ToolPolicyGate` {@link PolicyOptions} for a posture
 * via `resolvePosturePolicyConfig` from `@reactive-agents/tools`.
 */
export function buildToolPosturePolicy(posture: ToolPosture): PolicyOptions {
  if (posture === "explicit") {
    return {
      tools: {
        defaultAction: "allow",
        effects: TOOL_POSTURE_EFFECTS.explicit,
      },
    };
  }
  const postureOptions =
    posture === "auto" || posture === "answer-for-me" ? { allowWorkspaceWrites: true } : undefined;
  const resolved = resolvePosturePolicyConfig(posture, postureOptions);
  // `session-control` only records user-reviewed proposals (never mutates directly), so avoid
  // double-gating it behind ToolApprovalGate in non-read-only canonical postures.
  const rules =
    posture === "read-only"
      ? resolved.rules
      : { ...resolved.rules, "session-control": { action: "allow" as const } };
  return {
    tools: {
      posture,
      ...(postureOptions ? { postureOptions } : {}),
      defaultAction: resolved.defaultAction ?? "deny",
      ...(posture === "read-only" ? { defaultReason: READ_ONLY_DENY_REASON } : {}),
      ...(rules ? { rules } : {}),
      effects: TOOL_POSTURE_EFFECTS[posture],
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
  if (posture === "auto" || posture === "answer-for-me" || posture === "require-approval") {
    return {
      defaultAction: "allow",
      tools: { requireApproval: nonRead },
    };
  }
  if (posture === "edits-only") {
    return {
      defaultAction: "allow",
      tools: {
        allow: [...read, "file-edit", "file-write"],
        requireApproval: nonRead.filter((name) => name !== "file-edit" && name !== "file-write"),
      },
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
  /** Optional turn prompt used for Turn-0 intent promotions (e.g. `http-get` on URL/HTTP fetch intent). */
  readonly prompt?: string | undefined;
}

/** Resolved tool posture bundle reused across Cortex Chat and headless Autonomics/Gateway runs. */
export interface ToolPostureBundle {
  readonly posture: ToolPosture;
  readonly mergedTools: string[];
  readonly mcpConfigs: MCPServerConfig[];
  readonly disclosure?: "auto" | "discover" | "all" | undefined;
  /** Lean coding core (or read-only core) pinned on Iteration 0 under both `auto` and explicit `discover`. */
  readonly focusedTools?: readonly string[] | undefined;
  readonly toolPolicy?: PolicyOptions | undefined;
  readonly approvalPolicy?: CortexApprovalPolicy | undefined;
  /** True when the posture's shell is the read-only preset (`readOnlyShellConfig`). */
  readonly shellReadOnly?: true | undefined;
}

/**
 * The tool disclosure mode a run gets: an explicit non-empty `rawConfig.tools.disclosure` wins over
 * the posture default. Single resolution shared by the builder wiring and by prompt wording that
 * must match it (`discover-tools` is registered only under `discover`).
 */
export function resolveEffectiveToolDisclosure(
  rawConfig: Readonly<Record<string, unknown>> | undefined,
  postureDisclosure: string | undefined,
): string | undefined {
  const tools = rawConfig?.tools;
  const explicit =
    tools && typeof tools === "object" && !Array.isArray(tools)
      ? (tools as Record<string, unknown>).disclosure
      : undefined;
  return typeof explicit === "string" && explicit.trim().length > 0 ? explicit : postureDisclosure;
}

/**
 * The db-free part of a posture every Cortex path applies the same way: the `ToolPolicyGate` policy,
 * whether the approval gate runs (Read-only denies, it never asks), and whether the shell is the
 * read-only preset. {@link resolveToolPostureBundle} (chat, gateway, peers) and
 * {@link deskPostureGate} (desk runs) both read it, so a posture means the same gate everywhere.
 */
export function postureGateOf(posture: ToolPosture): {
  readonly toolPolicy: PolicyOptions;
  readonly asksApproval: boolean;
  readonly shellReadOnly: boolean;
} {
  return {
    toolPolicy: buildToolPosturePolicy(posture),
    asksApproval: posture !== "read-only",
    shellReadOnly: offersShell(posture) && shellIsReadOnly(posture),
  };
}

/**
 * The gate a desk run applies for the posture it chose, or `undefined` when it chose none (or the
 * legacy `explicit` one): such a run builds exactly as before, with no `toolPolicy`. A desk run keeps
 * its own tool selection, so the bundle's tool surface (`mergedTools`, disclosure, focused tools,
 * lazy MCP loader) is not applied; only the gate is.
 */
export function deskPostureGate(posture: unknown): ReturnType<typeof postureGateOf> | undefined {
  // Parsed again: a stray value (a caller that skipped the body schema) must never reach a policy.
  const parsed = parseToolPosture(posture);
  return parsed === undefined || parsed === "explicit" ? undefined : postureGateOf(parsed);
}

/**
 * The gate params a desk run builds with for the posture it chose (`buildCortexAgent` params):
 * `toolPolicy`, the run's own approval policy (dropped under Read-only, which denies and never
 * asks) and the read-only shell. No posture, or `explicit`: the approval policy only, as before.
 */
export function deskGateParams(
  posture: unknown,
  approvalPolicy: CortexApprovalPolicy | undefined,
): { approvalPolicy?: CortexApprovalPolicy; toolPolicy?: PolicyOptions; terminalShellReadOnly?: true } {
  const gate = deskPostureGate(posture);
  return {
    ...(approvalPolicy && gate?.asksApproval !== false ? { approvalPolicy } : {}),
    ...(gate ? { toolPolicy: gate.toolPolicy } : {}),
    ...(gate?.shellReadOnly ? { terminalShellReadOnly: true as const } : {}),
  };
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
    const gate = postureGateOf(posture);
    return {
      posture,
      mergedTools: toolPick,
      mcpConfigs: enableTools ? getEnabledMcpConfigsByIds(db, requestedMcpIds) : [],
      toolPolicy: enableTools ? gate.toolPolicy : undefined,
      approvalPolicy: enableTools ? effectiveApprovalPolicy(agentConfig, { headless }) : undefined,
    };
  }

  const activeMcpSet = new Set<string>([
    ...requestedMcpIds,
    ...(options?.activeMcpServerIds ?? []).filter((id) => id.length > 0),
  ]);
  const rawMcpConfigs =
    activeMcpSet.size > 0 ? getEnabledMcpConfigsByIds(db, [...activeMcpSet]) : [];
  // User-installed Cortex MCP servers default to `trust-hints` in `auto` / `answer-for-me`
  // when `trustMode` is unset (explicit `"ask"` or legacy readOnly/trustAnnotations are honored).
  const mcpConfigs: MCPServerConfig[] =
    posture === "auto" || posture === "answer-for-me"
      ? rawMcpConfigs.map((cfg) => {
          if (
            cfg.trustMode !== undefined ||
            cfg.readOnly !== undefined ||
            cfg.trustAnnotations !== undefined
          ) {
            return cfg;
          }
          const effective = resolveEffectiveMCPTrustMode(cfg, { posture, userInstalled: true });
          return effective === "ask" ? cfg : { ...cfg, trustMode: effective };
        })
      : rawMcpConfigs;

  const enabledMcpServers = listMcpServers(db).filter((s) => s.enabled !== 0);
  const longHorizon = isLongHorizonConfig(agentConfig);
  const catalog = buildToolCatalog(db).filter((entry) => entry.kind !== "meta" && entry.disabled !== true);
  const names = new Set<string>(["discover-tools", "activate-skill"]);
  const focused = new Set<string>();
  let hasEnabledMcp = enabledMcpServers.length > 0;
  const hasUnloadedLazyMcp = enabledMcpServers.some((s) => !activeMcpSet.has(s.server_id));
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
    if (entry.kind === "built-in" && !builtinOnSurface(posture, entry.name)) {
      continue;
    }
    names.add(entry.name);
    if (entry.kind === "built-in" && builtinFocusedUpFront(posture, entry.name, { longHorizon, prompt: options?.prompt })) {
      focused.add(entry.name);
    }
  }
  // The host shell is not a catalog entry (it registers only with `terminal`): name it here so the
  // build turns the shell on. Auto gets the classified shell, Read-only the read-only preset.
  if (offersShell(posture)) {
    names.add(SHELL_TOOL_NAME);
    if (surfacesToolsUpFront(posture)) focused.add(SHELL_TOOL_NAME);
  }
  if (hasEnabledMcp && includeLazyMcpLoader) {
    if (hasUnloadedLazyMcp) {
      names.add(LOAD_MCP_SERVER_TOOL_NAME);
      if (surfacesToolsUpFront(posture) && (posture !== "read-only" || longHorizon)) {
        focused.add(LOAD_MCP_SERVER_TOOL_NAME);
      }
    }
    // Represent enabled lazy MCP servers via `<server>/*` in `allowedTools` under postures that
    // allow MCP usage so tools from `load_mcp_server` / `discover-tools` are never blocked as
    // "not in allowedTools". Read-only keeps strict per-effect filtering (never widened).
    if (posture !== "read-only") {
      for (const srv of enabledMcpServers) {
        const srvName = srv.name.trim();
        if (srvName.length > 0) names.add(`${srvName}/*`);
      }
    }
  }

  const isOrchestrator =
    agentConfig.botRole === "orchestrator" || agentConfig.role === "orchestrator";
  const explicitDelegation = hasExplicitDelegationConfig(agentConfig);

  // Interactive chats permit `request_user_input` in `allowedTools` so `discover-tools` (and
  // Plan mode / explicit task intent) can surface it on demand without pinning it on default
  // short-horizon Turn 0.
  if (!headless && posture !== "read-only") {
    names.add("request_user_input");
  }
  // Surface sub-agent delegation tools on Turn 0 only when explicitly requested (bot delegation
  // config, explicit `dynamicSubAgents: { enabled: true }`, or `longHorizon`). In default
  // short-horizon `auto`, they stay registered & discoverable via `discover-tools` with zero
  // Turn-0 wire schema cost.
  if (posture !== "read-only" && (longHorizon || explicitDelegation)) {
    focused.add("spawn-agent");
    focused.add("spawn-agents");
  }

  const gate = postureGateOf(posture);
  const rawApprovalPolicy = gate.asksApproval ? effectiveApprovalPolicy(agentConfig, { headless }) : undefined;
  const approvalPolicy =
    rawApprovalPolicy &&
    (posture === "auto" || posture === "answer-for-me") &&
    rawApprovalPolicy.tools?.includes(SHELL_TOOL_NAME)
      ? (() => {
          const filtered = rawApprovalPolicy.tools.filter((t) => t !== SHELL_TOOL_NAME);
          const { tools: _dropped, ...rest } = rawApprovalPolicy;
          return filtered.length > 0 ? { ...rest, tools: filtered } : rest;
        })()
      : rawApprovalPolicy;

  return {
    posture,
    mergedTools: [...names],
    mcpConfigs,
    // Default short-horizon `auto` / `answer-for-me` / `read-only` use `"discover"` with
    // `focusedTools` so Turn 0 ships ONLY the lean core (<= 11 tools) while non-essential
    // heavy/orchestration tools (`manage-processes`, `spawn-agent`, `spawn-agents`,
    // `manage-agents`, `request_user_input`, `crypto-price`, `http-get`) stay discoverable
    // via `discover-tools`. `longHorizon` uses `"auto"` (allocator with calibrated budget);
    // orchestrator bots use `"all"`.
    ...(isOrchestrator
      ? { disclosure: "all" as const }
      : longHorizon && surfacesToolsUpFront(posture)
        ? { disclosure: "auto" as const }
        : { disclosure: "discover" as const }),
    ...(focused.size > 0 ? { focusedTools: [...focused] } : {}),
    ...(gate.shellReadOnly ? { shellReadOnly: true as const } : {}),
    toolPolicy: gate.toolPolicy,
    // Every posture but Read-only (which denies, never asks) runs with the approval gate, Auto and
    // Answer-for-me included: the `ToolPolicyGate` decides (`read`/`write` allow, `destructive`/
    // `unknown` require approval) and its explicit `allow` lifts a tool's static `requiresApproval`
    // (`ToolPolicyDecision.explicit`), so workspace writes run without a prompt while the gate pauses
    // the calls the posture holds for a person. Headless agents get `block` (refused and told).
    approvalPolicy,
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
