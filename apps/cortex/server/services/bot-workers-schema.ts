/**
 * SQLite schema migration, types, and row-mapping helpers for `cortex_bot_workers`.
 * Split out of `bot-workers.ts` to keep each service module compact.
 */
import { Schema } from "effect";
import type { getGatewayAgent } from "../db/queries.js";
import type { POSTURE_ESCALATION_STATUS } from "./posture-escalation.js";
import { parseToolPosture, type ToolPosture } from "./tool-posture.js";

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type BotWorkersDb = Parameters<typeof getGatewayAgent>[0];

/** Apply the `cortex_bot_workers` schema and indexes (idempotent). */
export function applyBotWorkersSchema(db: BotWorkersDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_bot_workers (
      id             TEXT PRIMARY KEY,
      parent_bot_id  TEXT    NOT NULL REFERENCES cortex_agents(agent_id) ON DELETE CASCADE,
      name           TEXT    NOT NULL,
      slug           TEXT    NOT NULL,
      session_id     TEXT    NOT NULL REFERENCES cortex_chat_sessions(session_id) ON DELETE CASCADE,
      status         TEXT    NOT NULL DEFAULT 'idle',
      provider       TEXT    NOT NULL,
      model          TEXT,
      tool_posture   TEXT    NOT NULL DEFAULT 'read-only',
      budget_cap_usd REAL,
      cost_usd       REAL    NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      last_active_at INTEGER NOT NULL,
      parent_run_id  TEXT,
      sub_agent_id   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bot_workers_parent
      ON cortex_bot_workers(parent_bot_id, last_active_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_workers_parent_slug
      ON cortex_bot_workers(parent_bot_id, slug);
  `);
  const cols = new Set(
    (db.prepare("PRAGMA table_info(cortex_bot_workers)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (!cols.has("parent_run_id")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN parent_run_id TEXT;");
  }
  if (!cols.has("sub_agent_id")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN sub_agent_id TEXT;");
  }
  if (!cols.has("archived_at")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN archived_at INTEGER;");
  }
  if (!cols.has("tokens_used")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0;");
  }
  if (!cols.has("attempts")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1;");
  }
  if (!cols.has("continued_from")) {
    db.exec("ALTER TABLE cortex_bot_workers ADD COLUMN continued_from TEXT;");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_workers_parent_subagent
      ON cortex_bot_workers(parent_bot_id, sub_agent_id)
      WHERE sub_agent_id IS NOT NULL;
  `);
}

/** Effect Schema for a dynamic worker's lifecycle status. */
export const BotWorkerStatusSchema = Schema.Literal(
  "running",
  "idle",
  "waiting",
  "completed",
  "failed",
  "stopped",
);

/** Supported dynamic worker statuses. */
export type BotWorkerStatus = Schema.Schema.Type<typeof BotWorkerStatusSchema>;

/** Persisted dynamic subagent worker attached to a parent Bot. */
export interface BotWorkerRecord {
  readonly id: string;
  readonly parentBotId: string;
  readonly name: string;
  readonly slug: string;
  readonly sessionId: string;
  readonly status: BotWorkerStatus;
  readonly provider: string;
  readonly model: string | null;
  readonly toolPosture: ToolPosture;
  readonly budgetCapUsd?: number;
  readonly costUsd: number;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly parentRunId?: string | null;
  readonly subAgentId?: string | null;
  readonly tokensUsed?: number;
  readonly attempts?: number;
  readonly continuedFrom?: string | null;
}

/** Input accepted by `spawnBotWorker` and `POST /api/autonomics/:id/workers`. */
export interface SpawnBotWorkerInput {
  readonly name?: unknown;
  readonly slug?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly toolPosture?: unknown;
  readonly budgetCapUsd?: unknown;
  readonly systemPrompt?: unknown;
  readonly status?: unknown;
  readonly parentRunId?: unknown;
  readonly subAgentId?: unknown;
  readonly wakeParentOnDone?: unknown;
}

/** Validation or lookup error returned by worker operations. */
export interface BotWorkerError {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | typeof POSTURE_ESCALATION_STATUS;
  readonly code: string;
  readonly error: string;
}

export type BotWorkerResult =
  | { readonly ok: true; readonly worker: BotWorkerRecord }
  | BotWorkerError;

export type ListBotWorkersResult =
  | { readonly ok: true; readonly botId: string; readonly workers: readonly BotWorkerRecord[] }
  | BotWorkerError;

export type MessageBotWorkerResult =
  | {
      readonly ok: true;
      readonly worker: BotWorkerRecord;
      readonly sessionId: string;
      readonly message: string;
    }
  | BotWorkerError;

export type DeleteBotWorkerResult =
  | { readonly ok: true; readonly id: string; readonly parentBotId: string; readonly sessionId: string }
  | BotWorkerError;

export type ArchiveBotWorkerResult =
  | { readonly ok: true; readonly id: string; readonly parentBotId: string; readonly archivedAt: number }
  | BotWorkerError;

export type ClearCompletedWorkersResult =
  | {
      readonly ok: true;
      readonly botId: string;
      readonly clearedCount: number;
      readonly clearedIds: readonly string[];
    }
  | BotWorkerError;

export interface WorkerRow {
  readonly id: string;
  readonly parent_bot_id: string;
  readonly name: string;
  readonly slug: string;
  readonly session_id: string;
  readonly status: string;
  readonly provider: string;
  readonly model: string | null;
  readonly tool_posture: string;
  readonly budget_cap_usd: number | null;
  readonly cost_usd: number;
  readonly created_at: number;
  readonly last_active_at: number;
  readonly parent_run_id?: string | null;
  readonly sub_agent_id?: string | null;
  readonly tokens_used?: number | null;
  readonly attempts?: number | null;
  readonly continued_from?: string | null;
}

export const VALID_WORKER_STATUSES = new Set<string>([
  "running",
  "idle",
  "waiting",
  "completed",
  "failed",
  "stopped",
]);

function normalizeStatus(raw: string): BotWorkerStatus {
  return VALID_WORKER_STATUSES.has(raw) ? (raw as BotWorkerStatus) : "idle";
}

export function rowToWorker(row: WorkerRow): BotWorkerRecord {
  return {
    id: row.id,
    parentBotId: row.parent_bot_id,
    name: row.name,
    slug: row.slug,
    sessionId: row.session_id,
    status: normalizeStatus(row.status),
    provider: row.provider,
    model: row.model ?? null,
    toolPosture: parseToolPosture(row.tool_posture) ?? "read-only",
    ...(row.budget_cap_usd !== null && Number.isFinite(row.budget_cap_usd)
      ? { budgetCapUsd: row.budget_cap_usd }
      : {}),
    costUsd: Number.isFinite(row.cost_usd) ? row.cost_usd : 0,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
    ...(row.sub_agent_id ? { subAgentId: row.sub_agent_id } : {}),
    ...(typeof row.tokens_used === "number" && Number.isFinite(row.tokens_used) && row.tokens_used > 0
      ? { tokensUsed: row.tokens_used }
      : {}),
    ...(typeof row.attempts === "number" && Number.isFinite(row.attempts) && row.attempts > 1
      ? { attempts: row.attempts }
      : {}),
    ...(row.continued_from ? { continuedFrom: row.continued_from } : {}),
  };
}
