import type { BuildCortexAgentParams, MCPServerConfig } from "./build-cortex-agent.js";
import { readStoredEgress, readStoredTierProfile } from "./autonomics-policy.js";
import {
  applyDefaultChatPosture,
  resolveToolPosture,
  resolveToolPostureBundle,
  type ToolCatalogDb,
  type ToolPostureBundle,
} from "./tool-posture.js";

/** Chat-build param steps live here for the session service; templates resolve in `chat-variables.ts`. */
export { templateChatParams } from "./chat-variables.js";
export { applyDefaultChatPosture, resolveToolPosture };

type ToolParamKeys = "mcpConfigs" | "agentTools" | "dynamicSubAgents" | "additionalToolNames" | "tierProfile" | "egress";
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
  if (posture !== "explicit") return true;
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
  const tierProfile = readStoredTierProfile(agentConfig);
  const egress = readStoredEgress(agentConfig);
  const out: MutableToolParams = {};
  if (tierProfile) out.tierProfile = tierProfile;
  if (egress) out.egress = egress;
  if (!enableTools) return out;

  const posture = resolveToolPosture(agentConfig);
  const isReadOnly = posture === "read-only";
  const dsa = agentConfig.dynamicSubAgents;
  const dsaRecord =
    dsa && typeof dsa === "object" && !Array.isArray(dsa)
      ? (dsa as Record<string, unknown>)
      : undefined;
  const dsaExplicitlyDisabled = dsaRecord?.enabled === false;
  const dsaExplicitlyEnabled = dsaRecord?.enabled === true;
  const autoDelegates = (posture === "auto" || posture === "answer-for-me") && !dsaExplicitlyDisabled;
  const dsaEnabled = !isReadOnly && (dsaExplicitlyEnabled || autoDelegates);
  const addl =
    typeof agentConfig.additionalToolNames === "string" ? agentConfig.additionalToolNames.trim() : "";

  if (mcpConfigs.length > 0) out.mcpConfigs = [...mcpConfigs];
  if (Array.isArray(agentConfig.agentTools) && agentConfig.agentTools.length > 0) {
    out.agentTools = agentConfig.agentTools as NonNullable<BuildCortexAgentParams["agentTools"]>;
  }
  if (dsaEnabled) {
    out.dynamicSubAgents = (dsaRecord
      ? { ...dsaRecord, enabled: true }
      : { enabled: true }) as NonNullable<BuildCortexAgentParams["dynamicSubAgents"]>;
  }
  if (addl.length > 0) out.additionalToolNames = addl;
  return out;
}

/** Resolved tool posture bundle for building a chat session's agent. */
export type ChatPostureParams = ToolPostureBundle;

/**
 * Derive tool allowlist, enabled MCP configs, progressive disclosure mode,
 * `ToolPolicyGate` policy, and `approvalPolicy` for a chat session from its
 * resolved {@link ToolPosture} via the shared {@link resolveToolPostureBundle} helper.
 */
export function chatPostureParams(
  agentConfig: Record<string, unknown>,
  db: ToolCatalogDb,
  options?: {
    readonly activeMcpServerIds?: readonly string[] | undefined;
    readonly prompt?: string | undefined;
  },
): ChatPostureParams {
  return resolveToolPostureBundle(agentConfig, db, {
    activeMcpServerIds: options?.activeMcpServerIds,
    headless: false,
    includeLazyMcpLoader: true,
    enableTools: resolveEnableTools(agentConfig),
    ...(options?.prompt !== undefined ? { prompt: options.prompt } : {}),
  });
}
