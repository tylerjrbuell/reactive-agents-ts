/**
 * Chat control extensions for the single registry-projected `cortex` tool and
 * its brace-free `cortex` `SKILL.md` (`apps/cortex/.agents/skills/cortex/SKILL.md`).
 *
 * Replaces the legacy intent-regex routers (`cortex-orchestration-skill.ts`,
 * `cortex-desk-skills.ts`) and 8 `*-chat-tools.ts` glue files with direct
 * posture-truthful wiring over `CortexOpDeps`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSKILLmd } from "@reactive-agents/reactive-intelligence";
import type { AvailableLazyServer, DefinedTool } from "@reactive-agents/tools";
import {
  CORTEX_READ_ONLY_SYSTEM_LINE,
  CORTEX_SKILL_NAME,
  CORTEX_SYSTEM_LINE,
  makeCortexChatTool,
} from "../ops/cortex-chat-tool.js";
import type { CortexOpDeps } from "../ops/types.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { findCallerBotIdForSession } from "./bot-worker-lookup.js";
import type { CortexSkillsConfig } from "./cortex-agent-config.js";
import { buildBotCommsProtocolLines, buildBotDelegationSystemLines } from "./bot-delegation-prompt.js";
import type { SessionControlPort } from "./chat-proposal-service.js";
import {
  availableLazyServers,
  composeLazyMcpExtensions,
  type HydrateMcpServerResult,
  type LazyMcpLiveStatus,
  type McpLazyTurnState,
} from "./mcp-lazy-loader.js";
import { resolveConnectedMcpServerNames } from "./mcp-connected-names.js";
import { makeSessionControlTool, SESSION_CONTROL_SYSTEM_LINE } from "./session-control-tool.js";
import { cortexBuiltinSkillsDir } from "./skill-directories.js";
import { resolveToolPosture, type ToolPosture } from "./tool-posture.js";
import { wantsCortexTool } from "./posture-tool-surface.js";

/** Hard token ceiling for the `cortex` skill catalog entry (`name` + `description`). */
export const CORTEX_SKILL_CATALOG_MAX_TOKENS = 120;

/** Summary of the bundled `cortex` skill with deterministic token estimates. */
export interface CortexSkillCatalog {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly catalogTokens: number;
  readonly bodyTokens: number;
}

/** Deterministic token estimate (chars / 4 rounded up) for budget guards and tests. */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : Math.ceil(trimmed.length / 4);
}

/** Directory containing Cortex's bundled `.agents/skills` packages. */
export function cortexSkillDir(): string {
  return cortexBuiltinSkillsDir();
}

/** Absolute path to the bundled `cortex/SKILL.md` file. */
export function cortexSkillFile(): string {
  return path.join(cortexSkillDir(), CORTEX_SKILL_NAME, "SKILL.md");
}

/** Load and parse the bundled `cortex` skill catalog entry. */
export function loadCortexSkillCatalog(
  filePath: string = cortexSkillFile(),
): CortexSkillCatalog | null {
  const parsed = parseSKILLmd(filePath);
  if (!parsed) return null;
  const catalogLine = `${parsed.name}: ${parsed.description}`;
  return {
    name: parsed.name,
    description: parsed.description,
    filePath: parsed.filePath,
    catalogTokens: estimateTokens(catalogLine),
    bodyTokens: estimateTokens(parsed.instructions),
  };
}

/** Add the bundled `apps/cortex/.agents/skills` root (and optionally pin `cortex`). */
export function withCortexSkill(
  skills: CortexSkillsConfig,
  opts: { readonly pin?: boolean } = {},
): CortexSkillsConfig {
  const dir = cortexSkillDir();
  if (!fs.existsSync(cortexSkillFile())) return skills;
  const paths = skills.paths.includes(dir) ? skills.paths : [...skills.paths, dir];
  const prevActivate = skills.activate ?? [];
  const hasPin = prevActivate.some((s) => s.toLowerCase() === CORTEX_SKILL_NAME);
  const activate = opts.pin && !hasPin ? [...prevActivate, CORTEX_SKILL_NAME] : prevActivate;
  return {
    ...skills,
    paths,
    ...(activate.length > 0 ? { activate } : {}),
  };
}

/**
 * Strip any pre-existing `cortex` pin from `skills.activate` so
 * `run-started.config.skills.pinned` stays truthful under `read-only` posture.
 */
export function withoutCortexSkillPin(skills: CortexSkillsConfig): CortexSkillsConfig {
  if (!skills.activate?.length) return skills;
  const filtered = skills.activate.filter((s) => s.toLowerCase() !== CORTEX_SKILL_NAME);
  if (filtered.length === skills.activate.length) return skills;
  const { activate: _dropped, ...rest } = skills;
  return filtered.length > 0 ? { ...rest, activate: filtered } : rest;
}

/** True when a chat session is an Orchestrator Autonomic's Home Chat. */
export function isOrchestratorHomeChat(
  cfg: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return cfg?.isBotHomeChat === true && cfg?.botRole === "orchestrator";
}

/**
 * Tracks explicit per-turn `/skill cortex` pins so a session rebuilds cleanly
 * when the user explicitly pins or unpins the built-in `cortex` skill.
 */
export class CortexTurnPinState {
  private readonly turnBuiltinPins = new Map<string, readonly string[]>();

  /** Explicit per-turn `/skill cortex` pins requested on the current turn. */
  builtinPins(sessionId: string): readonly string[] {
    return this.turnBuiltinPins.get(sessionId) ?? [];
  }

  /** True when the current turn explicitly pinned the `cortex` skill. */
  hasCortexPin(sessionId: string): boolean {
    return this.builtinPins(sessionId).includes(CORTEX_SKILL_NAME);
  }

  forget(sessionId: string): void {
    this.turnBuiltinPins.delete(sessionId);
  }

  async prepare(
    sessionId: string,
    cfg: Record<string, unknown>,
    opts: {
      readonly pins?: readonly string[] | undefined;
      readonly attached: boolean;
      readonly evict: () => Promise<void>;
    },
  ): Promise<boolean> {
    const nextPins = [
      ...new Set(
        (opts.pins ?? [])
          .map((p) => p.trim().toLowerCase())
          .filter((p) => p === CORTEX_SKILL_NAME),
      ),
    ].sort();
    const prevPins = this.turnBuiltinPins.get(sessionId) ?? [];
    if (nextPins.join(",") !== prevPins.join(",")) {
      if (nextPins.length > 0) this.turnBuiltinPins.set(sessionId, nextPins);
      else this.turnBuiltinPins.delete(sessionId);
      await opts.evict();
    }
    return opts.attached && (isOrchestratorHomeChat(cfg) || nextPins.includes(CORTEX_SKILL_NAME));
  }
}

/**
 * Decide whether the single `cortex` tool should be attached to a chat build: {@link wantsCortexTool}
 * (`posture-tool-surface.ts`) with the host's ops present.
 */
export function shouldAttachCortexTool(opts: {
  readonly cortexOps: CortexOpDeps | undefined;
  readonly posture: ToolPosture;
  readonly agentControl: boolean;
  /** The orchestrator's Bot Home Chat; any other Bot Home Chat or worker chat is read from `agentConfig` or `botSession`. */
  readonly orchestratorHome: boolean;
  readonly botSession?: boolean | undefined;
  readonly hasCortexPin: boolean;
  readonly agentConfig?: Readonly<Record<string, unknown>> | undefined;
}): boolean {
  if (!opts.cortexOps) return false;
  return wantsCortexTool({
    posture: opts.posture,
    agentControl: opts.agentControl,
    botHome:
      opts.orchestratorHome ||
      opts.botSession === true ||
      opts.agentConfig?.isBotHomeChat === true ||
      opts.agentConfig?.isBotWorkerChat === true,
    hasCortexPin: opts.hasCortexPin,
    agentConfig: opts.agentConfig,
  });
}

/** Compose `session-control`, the single `cortex` tool, and lazy MCP loader extensions for chat. */
export function composeChatControlExtensions(params: {
  readonly sessionId: string;
  readonly agentControl: boolean;
  readonly posture?: ToolPosture | undefined;
  readonly pinState?: CortexTurnPinState | undefined;
  readonly sessionControl: SessionControlPort | undefined;
  readonly cortexOps: CortexOpDeps | undefined;
  readonly lazyMcp?: {
    readonly db: CortexDb;
    readonly state: McpLazyTurnState;
    readonly agentConfig: Record<string, unknown>;
    readonly onLoaded?: (() => void) | undefined;
    readonly hydrateServer?: ((serverId: string) => Promise<HydrateMcpServerResult>) | undefined;
    readonly onHydrationStatus?: ((serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void) | undefined;
    readonly liveStatus?: LazyMcpLiveStatus | undefined;
  };
}): {
  readonly extraTools: readonly DefinedTool[];
  readonly systemLines: readonly string[];
  readonly cortexToolAttached: boolean;
  readonly availableLazyServers?: () => ReadonlyArray<AvailableLazyServer>;
} {
  const extraTools: DefinedTool[] = [];
  const systemLines: string[] = [];

  if (params.agentControl && params.sessionControl) {
    extraTools.push(makeSessionControlTool(params.sessionId, params.sessionControl));
    systemLines.push(SESSION_CONTROL_SYSTEM_LINE);
  }

  const agentCfg = params.lazyMcp?.agentConfig;
  const effectivePosture: ToolPosture =
    params.posture ?? (agentCfg ? resolveToolPosture(agentCfg) : "explicit");
  const isReadOnly = effectivePosture === "read-only";
  const isBotHomeChat = agentCfg?.isBotHomeChat === true;
  const botRole = typeof agentCfg?.botRole === "string" ? agentCfg.botRole : undefined;
  const botId = typeof agentCfg?.botId === "string" ? agentCfg.botId : undefined;
  const orchestratorHome = isOrchestratorHomeChat(agentCfg);
  const hasCortexPin = params.pinState?.hasCortexPin(params.sessionId) ?? false;
  const dsaRaw = agentCfg?.dynamicSubAgents;
  const dynamicSubAgentsEnabled =
    !isReadOnly &&
    (dsaRaw === true ||
      (typeof dsaRaw === "object" &&
        dsaRaw !== null &&
        !Array.isArray(dsaRaw) &&
        (dsaRaw as { enabled?: unknown }).enabled === true));

  // The Bot this Home Chat or worker chat acts as, read from server records (not session config).
  const callerBotId = params.cortexOps
    ? findCallerBotIdForSession(params.cortexOps.db, params.sessionId)
    : null;

  const cortexToolAttached = shouldAttachCortexTool({
    cortexOps: params.cortexOps,
    posture: effectivePosture,
    agentControl: params.agentControl,
    orchestratorHome,
    botSession: callerBotId !== null,
    hasCortexPin,
    agentConfig: agentCfg,
  });

  const configuredMcpIds = Array.isArray(agentCfg?.mcpServerIds)
    ? agentCfg.mcpServerIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];

  if (cortexToolAttached && params.cortexOps) {
    const baseOps = params.cortexOps;
    const lazyMcp = params.lazyMcp;
    const sessionCortexOps: CortexOpDeps = {
      ...baseOps,
      ...(callerBotId !== null ? { callerBotId } : {}),
      ...(lazyMcp
        ? {
            getConnectedMcpServerNames: () =>
              resolveConnectedMcpServerNames({
                db: lazyMcp.db,
                sessionId: params.sessionId,
                state: lazyMcp.state,
                configuredServerIds: configuredMcpIds,
                liveStatus: lazyMcp.liveStatus,
              }),
          }
        : {}),
    };
    extraTools.push(
      makeCortexChatTool(sessionCortexOps, {
        posture: effectivePosture,
        sessionId: params.sessionId,
      }),
    );
    systemLines.push(isReadOnly ? CORTEX_READ_ONLY_SYSTEM_LINE : CORTEX_SYSTEM_LINE);
  }

  if (isBotHomeChat && !isReadOnly) {
    systemLines.push(...buildBotCommsProtocolLines());
  }

  if (isBotHomeChat && (botRole === "orchestrator" || dynamicSubAgentsEnabled) && !isReadOnly) {
    systemLines.push(
      ...buildBotDelegationSystemLines({
        role: botRole,
        dynamicSubAgents: dynamicSubAgentsEnabled,
        botId,
        hasWorkerTools: cortexToolAttached,
      }),
    );
  }

  let lazyServersProvider: (() => ReadonlyArray<AvailableLazyServer>) | undefined;
  if (params.lazyMcp) {
    const lazyMcp = params.lazyMcp;
    const posture = resolveToolPosture(lazyMcp.agentConfig);
    const mcpExt = composeLazyMcpExtensions({
      sessionId: params.sessionId,
      db: lazyMcp.db,
      state: lazyMcp.state,
      posture,
      connectedServerIds: configuredMcpIds,
      onLoaded: lazyMcp.onLoaded,
      ...(lazyMcp.hydrateServer ? { hydrateServer: lazyMcp.hydrateServer } : {}),
      ...(lazyMcp.onHydrationStatus ? { onHydrationStatus: lazyMcp.onHydrationStatus } : {}),
      ...(lazyMcp.liveStatus ? { liveHydration: true } : {}),
    });
    extraTools.push(...mcpExt.extraTools);
    systemLines.push(...mcpExt.systemLines);
    if (posture !== "explicit") {
      lazyServersProvider = () => {
        const live = lazyMcp.liveStatus;
        const loadedIds = live
          ? new Set([...configuredMcpIds, ...live.mountedServerIds])
          : new Set([...configuredMcpIds, ...lazyMcp.state.loadedIds(params.sessionId, lazyMcp.db)]);
        return availableLazyServers(lazyMcp.db, loadedIds, {
          ...(live ? { pendingServerIds: live.pendingServerIds, failedServers: live.failedServers } : {}),
        });
      };
    }
  }

  return {
    extraTools,
    systemLines,
    cortexToolAttached,
    ...(lazyServersProvider ? { availableLazyServers: lazyServersProvider } : {}),
  };
}

/** Attach the bundled `cortex` skill path when the `cortex` tool is attached and posture is not `read-only`. */
export function resolveChatCortexSkills(
  skills: CortexSkillsConfig,
  opts: {
    readonly cortexToolAttached: boolean;
    readonly posture?: ToolPosture | undefined;
    readonly pinCortex?: boolean | undefined;
  },
): CortexSkillsConfig {
  if (opts.posture === "read-only") {
    return withoutCortexSkillPin(skills);
  }
  if (opts.cortexToolAttached) {
    return withCortexSkill(skills, { pin: opts.pinCortex === true });
  }
  return skills;
}
