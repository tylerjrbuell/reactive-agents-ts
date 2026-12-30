/**
 * Dedicated Bot Home Chat service (Issue #470, Slice A).
 *
 * Single shared backend resource managing:
 * - Canonical `homeSessionId` provisioning (auto on create, lazy migration for
 *   existing bots, idempotent on repeat calls).
 * - 1:1 `AgentConfig` + memory namespace binding (`stableAgentId = botId`) so
 *   Home Chat turns run with the Bot's own provider, model, toolPosture,
 *   strategy, tierProfile, maxIterations, soul/instructions, egress, budget,
 *   MCP servers, and persistent memory.
 * - Projection of inline Autonomous Run Cards from `cortex_runs` +
 *   `cortex_trigger_firings` + `cortex_triggers` (excluding interactive Home
 *   Chat turns).
 */
import {
  createChatSession,
  getChatSession,
  renameSession,
  updateSessionAgentConfig,
  type ChatSessionRow,
} from "../db/chat-queries.js";
import { getGatewayAgent, updateGatewayAgent, type GatewayAgentRow } from "../db/queries.js";
import { oneLogMirrorFor } from "../db/one-log-backfill.js";
import {
  asOptionalString,
  isRecord,
  readStoredBudget,
  readStoredMaxIterations,
  readStoredMcpServerIds,
  resolveBotDynamicSubAgents,
  resolveBotRole,
} from "./autonomics-config.js";
import {
  readStoredEgress,
  readStoredStrategy,
  readStoredTierProfile,
} from "./autonomics-policy.js";
import { parseToolPosture } from "./tool-posture.js";
import type { UpdateAutonomicInput } from "./autonomics.js";

/** Keys in `cortex_chat_sessions.agent_config` owned by the Bot's `cortex_agents` record. */
const BOT_MANAGED_HOME_CHAT_KEYS = [
  "provider",
  "model",
  "toolPosture",
  "strategy",
  "tierProfile",
  "egress",
  "maxIterations",
  "askBeforeRiskyTools",
  "dynamicSubAgents",
  "budget",
  "mcpServerIds",
  "systemPrompt",
  "memory",
  "botId",
  "botRole",
  "isBotHomeChat",
] as const;

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type BotHomeChatDb = Parameters<typeof getGatewayAgent>[0];

/** Compact autonomous run outcome card projected into a Bot's Home Chat feed. */
export interface BotAutonomousRunCard {
  readonly runId: string;
  readonly agentId: string;
  readonly status: string;
  readonly ending: string | null;
  readonly startedAt: number;
  readonly completedAt: number | null;
  readonly durationMs: number | null;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly costComplete: boolean;
  readonly provider: string | null;
  readonly model: string | null;
  readonly triggerLabel: string;
  readonly triggerKind: string | null;
  readonly summary: string;
}

/** Result of {@link ensureBotHomeSession}. */
export type EnsureBotHomeSessionResult =
  | {
      readonly ok: true;
      readonly botId: string;
      readonly homeSessionId: string;
      readonly created: boolean;
      readonly session: ChatSessionRow;
    }
  | {
      readonly ok: false;
      readonly status: 404;
      readonly code: "not-found";
      readonly error: string;
    };

function parseConfigJson(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isConfiguredAutonomic(config: Record<string, unknown>): boolean {
  return isRecord(config.autonomic) && isRecord(config.autonomic.manifest);
}

/** Canonical display title for a Bot's Home Chat session. */
export function botHomeSessionTitle(row: Pick<GatewayAgentRow, "agent_id" | "name">): string {
  const label = row.name.trim() || row.agent_id;
  return `${label} · Home`;
}

/**
 * Derive the 1:1 `cortex_chat_sessions.agent_config` payload from a Bot's
 * stored `cortex_agents` row so chatting in Home Chat uses that Bot's exact
 * provider, model, posture, strategy, tier profile, iteration cap, Soul,
 * egress policy, budget, MCP servers, and persistent memory namespace.
 */
export function buildBotHomeChatConfig(row: GatewayAgentRow): Record<string, unknown> {
  const cfg = parseConfigJson(row.config);
  const provider = asOptionalString(cfg.provider) ?? "anthropic";
  const model = asOptionalString(cfg.model);
  const toolPosture = parseToolPosture(cfg.toolPosture) ?? "explicit";
  const strategy = readStoredStrategy(cfg);
  const tierProfile = readStoredTierProfile(cfg);
  const egress = readStoredEgress(cfg);
  const maxIterations = readStoredMaxIterations(cfg);
  const askBeforeRiskyTools = cfg.askBeforeRiskyTools !== false;
  const budget = readStoredBudget(cfg);
  const mcpServerIds = readStoredMcpServerIds(cfg);
  const systemPrompt = asOptionalString(cfg.systemPrompt);
  const dynamicSubAgents = resolveBotDynamicSubAgents(cfg, row.agent_id);
  const botRole = resolveBotRole(cfg, row.agent_id);

  return {
    provider,
    ...(model !== undefined ? { model } : {}),
    toolPosture,
    ...(strategy ? { strategy } : {}),
    ...(tierProfile ? { tierProfile } : {}),
    ...(egress ? { egress } : {}),
    maxIterations,
    askBeforeRiskyTools,
    ...(dynamicSubAgents ? { dynamicSubAgents } : {}),
    ...(budget ? { budget } : {}),
    ...(mcpServerIds.length > 0 ? { mcpServerIds: [...mcpServerIds] } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    memory: { working: true, episodic: true, semantic: true },
    botId: row.agent_id,
    botRole,
    isBotHomeChat: true,
  };
}

/**
 * Merge a Bot's canonical config onto an existing Home Chat session's
 * `agent_config`: Bot-managed fields reflect the Bot record (including
 * clearing fields unset on the Bot), while chat-only overrides (`enableTools`,
 * `tools`, `thinking`, `workspace`, `skills`, etc.) are preserved across reloads.
 */
export function mergeBotHomeChatConfig(
  existingConfig: Record<string, unknown>,
  row: GatewayAgentRow,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existingConfig };
  for (const key of BOT_MANAGED_HOME_CHAT_KEYS) {
    delete merged[key];
  }
  return {
    ...merged,
    ...buildBotHomeChatConfig(row),
  };
}

/**
 * True when a chat session is a general `/chat` session rather than a
 * Bot Home Chat or dynamic Bot Worker session.
 */
export function isGeneralChatSession(session: Pick<ChatSessionRow, "agentConfig">): boolean {
  const cfg = session.agentConfig;
  return (
    cfg.isBotHomeChat !== true &&
    cfg.isBotWorkerChat !== true &&
    typeof cfg.botId !== "string" &&
    typeof cfg.workerId !== "string" &&
    typeof cfg.parentBotId !== "string"
  );
}

/**
 * Look up the Bot `agent_id` whose `home_session_id` equals `sessionId`,
 * or `null` when `sessionId` is a regular chat session.
 */
export function findBotIdForHomeSession(db: BotHomeChatDb, sessionId: string): string | null {
  const row = db
    .prepare(`SELECT agent_id FROM cortex_agents WHERE home_session_id = ? LIMIT 1`)
    .get(sessionId) as { agent_id: string } | null;
  return row?.agent_id ?? null;
}

/**
 * Extract Bot-managed fields from a `PATCH /api/chat/sessions/:id/config`
 * payload so changes made in Bot Home Chat's quick bar / slash commands
 * persist back to the bound Bot record (single source of truth across reload).
 * Returns `null` when the patch only touches chat-session-specific fields.
 */
export function extractBotPatchFromHomeChatPatch(
  patch: Record<string, unknown>,
): UpdateAutonomicInput | null {
  const out: Record<string, unknown> = {};

  if (patch.toolPosture !== undefined) {
    const posture = parseToolPosture(patch.toolPosture);
    if (posture !== undefined) out.toolPosture = posture;
  }
  if (typeof patch.provider === "string" && patch.provider.trim().length > 0) {
    out.provider = patch.provider.trim();
  }
  if (typeof patch.model === "string") {
    const trimmed = patch.model.trim();
    out.model = trimmed.length > 0 ? trimmed : null;
  } else if (patch.model === null) {
    out.model = null;
  }
  if (typeof patch.maxIterations === "number" && Number.isFinite(patch.maxIterations) && patch.maxIterations > 0) {
    out.maxIterations = Math.floor(patch.maxIterations);
  }
  if (typeof patch.strategy === "string") {
    const trimmed = patch.strategy.trim();
    out.strategy = trimmed.length > 0 ? trimmed : null;
  } else if (patch.strategy === null) {
    out.strategy = null;
  }
  if (typeof patch.systemPrompt === "string") {
    out.systemPrompt = patch.systemPrompt;
  }
  if (typeof patch.askBeforeRiskyTools === "boolean") {
    out.askBeforeRiskyTools = patch.askBeforeRiskyTools;
  }
  if (typeof patch.dynamicSubAgents === "boolean") {
    out.dynamicSubAgents = patch.dynamicSubAgents;
  } else if (isRecord(patch.dynamicSubAgents) && typeof patch.dynamicSubAgents.enabled === "boolean") {
    out.dynamicSubAgents = patch.dynamicSubAgents.enabled;
  }
  if (patch.budget === null || isRecord(patch.budget)) {
    out.budget = patch.budget;
  }
  if (Array.isArray(patch.mcpServerIds)) {
    out.mcpServerIds = patch.mcpServerIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  }

  return Object.keys(out).length > 0 ? (out as UpdateAutonomicInput) : null;
}

/**
 * Ensure a Bot has its canonical `homeSessionId`.
 * - Auto-provisions on first call (create or lazy migration for legacy Bots).
 * - Idempotent on subsequent calls, keeping the session's `agent_config` and
 *   title synced to the Bot's latest saved config.
 */
export function ensureBotHomeSession(
  db: BotHomeChatDb,
  botId: string,
): EnsureBotHomeSessionResult {
  const row = getGatewayAgent(db, botId);
  if (!row || !isConfiguredAutonomic(parseConfigJson(row.config))) {
    return {
      ok: false,
      status: 404,
      code: "not-found",
      error: `Autonomic "${botId}" not found.`,
    };
  }

  const expectedConfig = buildBotHomeChatConfig(row);
  const expectedTitle = botHomeSessionTitle(row);

  if (row.home_session_id) {
    const existing = getChatSession(db, row.home_session_id);
    if (existing) {
      updateSessionAgentConfig(db, existing.sessionId, mergeBotHomeChatConfig(existing.agentConfig, row));
      if (existing.name !== expectedTitle) {
        renameSession(db, existing.sessionId, expectedTitle);
      }
      const synced = getChatSession(db, existing.sessionId) ?? existing;
      return {
        ok: true,
        botId,
        homeSessionId: synced.sessionId,
        created: false,
        session: synced,
      };
    }
  }

  const sessionId = createChatSession(db, {
    name: expectedTitle,
    agentConfig: expectedConfig,
    stableAgentId: row.agent_id,
  });
  updateGatewayAgent(db, botId, { homeSessionId: sessionId });
  const createdSession = getChatSession(db, sessionId);
  if (!createdSession) {
    return {
      ok: false,
      status: 404,
      code: "not-found",
      error: `Failed to initialize Home Chat session for "${botId}".`,
    };
  }
  return {
    ok: true,
    botId,
    homeSessionId: sessionId,
    created: true,
    session: createdSession,
  };
}

/**
 * Sync an existing Bot's Home Chat session config and title after a Bot
 * mutation (`updateAutonomic`). No-op if the Bot does not yet have a home
 * session (lazy migration will create it with the latest config on first open).
 */
export function syncBotHomeSessionConfig(db: BotHomeChatDb, botId: string): void {
  const row = getGatewayAgent(db, botId);
  if (!row || !row.home_session_id) return;
  const existing = getChatSession(db, row.home_session_id);
  if (!existing) return;
  updateSessionAgentConfig(db, existing.sessionId, mergeBotHomeChatConfig(existing.agentConfig, row));
  const title = botHomeSessionTitle(row);
  if (existing.name !== title) {
    renameSession(db, existing.sessionId, title);
  }
}

interface AutonomousRunQueryRow {
  readonly run_id: string;
  readonly agent_id: string;
  readonly status: string;
  readonly ending: string | null;
  readonly started_at: number;
  readonly completed_at: number | null;
  readonly tokens_used: number;
  readonly cost_usd: number;
  readonly cost_complete: number | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly debrief: string | null;
  readonly error_message: string | null;
  readonly trigger_name: string | null;
  readonly trigger_kind: string | null;
  readonly event_name: string | null;
  readonly rendered_prompt: string | null;
}

function extractRunSummary(row: AutonomousRunQueryRow): string {
  if (row.debrief) {
    try {
      const parsed: unknown = JSON.parse(row.debrief);
      if (isRecord(parsed)) {
        const s = asOptionalString(parsed.summary) ?? asOptionalString(parsed.outcome);
        if (s) return s;
      }
    } catch {
      const trimmed = row.debrief.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  if (row.error_message && row.error_message.trim().length > 0) {
    return row.error_message.trim();
  }
  if (row.rendered_prompt && row.rendered_prompt.trim().length > 0) {
    return row.rendered_prompt.trim();
  }
  // A live row has nothing true to say yet: no placeholder text (the UI shows the live state itself).
  if (row.status === "live") return "";
  return row.status === "failed" ? "Run ended with an error." : "Autonomous run finished.";
}

function resolveTriggerLabel(row: AutonomousRunQueryRow): string {
  if (row.trigger_name && row.trigger_name.trim().length > 0) {
    return row.trigger_name.trim();
  }
  if (row.event_name && row.event_name.trim().length > 0) {
    return `Event: ${row.event_name.trim()}`;
  }
  return "Scheduled / manual run";
}

/**
 * Project recent autonomous (non-Home-Chat-turn) runs for a Bot into compact
 * outcome cards suitable for rendering inline inside the Bot's Home Chat view.
 */
export function projectBotAutonomousRuns(
  db: BotHomeChatDb,
  botId: string,
  limit = 12,
): readonly BotAutonomousRunCard[] {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const row = getGatewayAgent(db, botId);
  const homeSessionId = row?.home_session_id ?? "";

  oneLogMirrorFor(db);
  const rows = db
    .prepare(
      `SELECT
         r.run_id,
         r.agent_id,
         r.status,
         r.ending,
         r.started_at,
         r.completed_at,
         r.tokens_used,
         r.cost_usd,
         r.cost_complete,
         r.provider,
         r.model,
         r.debrief,
         r.error_message,
         t.name AS trigger_name,
         t.kind AS trigger_kind,
         f.event_name,
         f.rendered_prompt
       FROM cortex_runs r
       LEFT JOIN cortex_trigger_firings f
         ON f.run_id = r.run_id AND f.autonomic_id = r.agent_id
       LEFT JOIN cortex_triggers t
         ON t.trigger_id = f.trigger_id
       WHERE r.agent_id = ?
         AND (
           ? = ''
           OR (
             r.run_id NOT IN (
               SELECT DISTINCT json_extract(payload_json, '$.runId')
               FROM session_entries
               WHERE session_id = ? AND json_extract(payload_json, '$.runId') IS NOT NULL
             )
             AND r.run_id NOT IN (
               SELECT DISTINCT run_id FROM cortex_events
               WHERE session_id = ? AND run_id IS NOT NULL
             )
           )
         )
       GROUP BY r.run_id
       ORDER BY r.started_at DESC
       LIMIT ?`,
    )
    .all(botId, homeSessionId, homeSessionId, homeSessionId, safeLimit) as AutonomousRunQueryRow[];

  return rows.map((r) => ({
    runId: r.run_id,
    agentId: r.agent_id,
    status: r.status,
    ending: r.ending,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    durationMs: r.completed_at !== null ? Math.max(0, r.completed_at - r.started_at) : null,
    tokensUsed: r.tokens_used,
    costUsd: r.cost_usd,
    costComplete: r.cost_complete !== 0,
    provider: r.provider,
    model: r.model,
    triggerLabel: resolveTriggerLabel(r),
    triggerKind: r.trigger_kind,
    summary: extractRunSummary(r),
  }));
}
