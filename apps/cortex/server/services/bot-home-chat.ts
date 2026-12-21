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
import {
  asOptionalString,
  isRecord,
  readStoredBudget,
  readStoredMaxIterations,
  readStoredMcpServerIds,
} from "./autonomics-config.js";
import {
  readStoredEgress,
  readStoredStrategy,
  readStoredTierProfile,
} from "./autonomics-policy.js";
import { parseToolPosture } from "./tool-posture.js";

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

  return {
    provider,
    ...(model !== undefined ? { model } : {}),
    toolPosture,
    ...(strategy ? { strategy } : {}),
    ...(tierProfile ? { tierProfile } : {}),
    ...(egress ? { egress } : {}),
    maxIterations,
    askBeforeRiskyTools,
    ...(budget ? { budget } : {}),
    ...(mcpServerIds.length > 0 ? { mcpServerIds: [...mcpServerIds] } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    memory: { working: true, episodic: true, semantic: true },
    botId: row.agent_id,
    isBotHomeChat: true,
  };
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
      updateSessionAgentConfig(db, existing.sessionId, expectedConfig);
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
  updateSessionAgentConfig(db, existing.sessionId, buildBotHomeChatConfig(row));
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
  if (row.status === "live") return "Autonomous run in progress…";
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
           OR r.run_id NOT IN (
             SELECT run_id FROM cortex_chat_turns
             WHERE session_id = ? AND run_id IS NOT NULL
           )
         )
       GROUP BY r.run_id
       ORDER BY r.started_at DESC
       LIMIT ?`,
    )
    .all(botId, homeSessionId, homeSessionId, safeLimit) as AutonomousRunQueryRow[];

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
