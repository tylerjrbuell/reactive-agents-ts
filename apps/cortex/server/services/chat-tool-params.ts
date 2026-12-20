import type { PolicyOptions } from "@reactive-agents/runtime";
import type { BuildCortexAgentParams, MCPServerConfig } from "./build-cortex-agent.js";
import { effectiveApprovalPolicy, type CortexApprovalPolicy } from "./approval-policy.js";
import { buildToolCatalog, approvalRequiredToolNames } from "./tool-catalog.js";
import { getEnabledMcpConfigsByIds } from "../db/mcp-queries.js";
import { LOAD_MCP_SERVER_TOOL_NAME } from "./mcp-lazy-loader.js";
import {
  applyDefaultChatPosture,
  buildToolPosturePolicy,
  isMutatingToolName,
  resolveToolPosture,
  type ToolPosture,
} from "./tool-posture.js";

/** Chat-build param steps live here for the session service; templates resolve in `chat-variables.ts`. */
export { templateChatParams } from "./chat-variables.js";
export { applyDefaultChatPosture, resolveToolPosture };

type ToolParamKeys = "mcpConfigs" | "agentTools" | "dynamicSubAgents" | "additionalToolNames";
type ToolParams = Partial<Pick<BuildCortexAgentParams, ToolParamKeys>>;
/** Mutable counterpart so fields can be assigned conditionally (Pick keeps `readonly`). */
type MutableToolParams = { -readonly [K in ToolParamKeys]?: NonNullable<BuildCortexAgentParams[K]> };

/**
 * Whether a chat session runs with tools. An explicit `enableTools` wins (false
 * is the "tools off" switch); otherwise tools are on exactly when the config
 * selects any, so a visible selection is never silently ignored. `agentControl`
 * (the `session-control` tool) needs the tool loop, so it wins over an explicit `enableTools: false`.
 */
export function resolveEnableTools(cfg: Record<string, unknown>): boolean {
  if (cfg.agentControl === true) return true;
  const posture = resolveToolPosture(cfg);
  if (posture === "auto" || posture === "read-only") return true;
  if (typeof cfg.enableTools === "boolean") return cfg.enableTools;
  const nonEmpty = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
  const dsa = cfg.dynamicSubAgents;
  return (
    nonEmpty(cfg.tools) ||
    nonEmpty(cfg.mcpServerIds) ||
    nonEmpty(cfg.agentTools) ||
    (!!dsa && typeof dsa === "object" && (dsa as { enabled?: unknown }).enabled === true) ||
    cfg.terminalTools === true ||
    (typeof cfg.additionalToolNames === "string" && cfg.additionalToolNames.trim() !== "")
  );
}

/**
 * Tool-related `buildCortexAgent` params derived from a chat session's agent
 * config — mirrors the Lab run path (`runner-service.ts` start()). When
 * `enableTools` is false the agent runs tool-less, so every tool field is omitted.
 * `mcpConfigs` is resolved by the caller (id -> config) and passed in.
 */
export function chatToolParams(
  agentConfig: Record<string, unknown>,
  enableTools: boolean,
  mcpConfigs: readonly MCPServerConfig[],
): ToolParams {
  if (!enableTools) return {};

  const dsa = agentConfig.dynamicSubAgents;
  const dsaEnabled =
    !!dsa &&
    typeof dsa === "object" &&
    !Array.isArray(dsa) &&
    (dsa as { enabled?: unknown }).enabled === true;
  const addl =
    typeof agentConfig.additionalToolNames === "string" ? agentConfig.additionalToolNames.trim() : "";

  const out: MutableToolParams = {};
  if (mcpConfigs.length > 0) out.mcpConfigs = [...mcpConfigs];
  if (Array.isArray(agentConfig.agentTools) && agentConfig.agentTools.length > 0) {
    out.agentTools = agentConfig.agentTools as NonNullable<BuildCortexAgentParams["agentTools"]>;
  }
  if (dsaEnabled) out.dynamicSubAgents = dsa as NonNullable<BuildCortexAgentParams["dynamicSubAgents"]>;
  if (addl.length > 0) out.additionalToolNames = addl;
  return out;
}

/** Resolved tool posture bundle for building a chat session's agent. */
export interface ChatPostureParams {
  readonly posture: ToolPosture;
  readonly mergedTools: string[];
  readonly mcpConfigs: MCPServerConfig[];
  readonly disclosure?: "discover" | undefined;
  readonly toolPolicy?: PolicyOptions | undefined;
  readonly approvalPolicy?: CortexApprovalPolicy | undefined;
}

/**
 * Derive tool allowlist, enabled MCP configs, progressive disclosure mode,
 * `ToolPolicyGate` policy, and `approvalPolicy` for a chat session from its
 * resolved {@link ToolPosture}.
 *
 * In `auto` / `read-only` mode, MCP servers are loaded lazily: only server IDs
 * explicitly listed in `agentConfig.mcpServerIds` or previously pulled on demand
 * (`options.activeMcpServerIds`) are resolved into `mcpConfigs` and promoted
 * into `mergedTools`.
 */
export function chatPostureParams(
  agentConfig: Record<string, unknown>,
  db: Parameters<typeof buildToolCatalog>[0],
  options?: { readonly activeMcpServerIds?: readonly string[] | undefined },
): ChatPostureParams {
  const posture = resolveToolPosture(agentConfig);
  const approvalSet = new Set(approvalRequiredToolNames());
  const requestedMcpIds = Array.isArray(agentConfig.mcpServerIds)
    ? (agentConfig.mcpServerIds as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];

  if (posture === "explicit") {
    const toolPick = Array.isArray(agentConfig.tools)
      ? (agentConfig.tools as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const enableTools = resolveEnableTools(agentConfig);
    return {
      posture,
      mergedTools: toolPick,
      mcpConfigs: enableTools ? getEnabledMcpConfigsByIds(db, requestedMcpIds) : [],
      approvalPolicy: enableTools ? effectiveApprovalPolicy(agentConfig) : undefined,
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
  if (hasEnabledMcp) {
    names.add(LOAD_MCP_SERVER_TOOL_NAME);
  }

  return {
    posture,
    mergedTools: [...names],
    mcpConfigs,
    disclosure: "discover",
    toolPolicy: buildToolPosturePolicy(posture),
    approvalPolicy: posture === "auto" ? effectiveApprovalPolicy(agentConfig) : undefined,
  };
}
