/**
 * Queries for `cortex_queued_wakes`, the durable queue of fenced wake messages (worker reports and peer
 * messages) held for a Bot whose Home Chat could not take a turn yet: the Bot is paused, or a turn is
 * already running. A queued wake survives a restart and is dispatched on the next boundary (the running
 * turn ends, the Bot resumes, or Cortex starts).
 */
import type { getGatewayAgent } from "./queries.js";

/** SQLite handle matching `db/queries.ts` (zero new `bun:sqlite` imports). */
export type QueuedWakeDb = Parameters<typeof getGatewayAgent>[0];

/** Where a queued wake came from. */
export type QueuedWakeSource = "worker" | "peer" | "reflex";

/** One queued, already fenced wake message. */
export interface QueuedWakeRecord {
  readonly wakeId: string;
  readonly botId: string;
  readonly source: QueuedWakeSource;
  /** The `WakeupBoundary`-fenced message text delivered to the Home Chat. */
  readonly content: string;
  /** Source-specific fields (worker id/name/slug/kind, peer message id), JSON-encoded in the table. */
  readonly meta: Readonly<Record<string, unknown>>;
  readonly queuedAt: number;
}

interface QueuedWakeRow {
  readonly wake_id: string;
  readonly bot_id: string;
  readonly source: string;
  readonly content: string;
  readonly meta: string;
  readonly queued_at: number;
}

const ensuredDbs = new WeakSet<object>();

/**
 * Create `cortex_queued_wakes` (idempotent) once per database handle; every query below calls it.
 * It lives here and not in `applySchema` because `db/schema.ts` sits at the 800-line size ledger limit
 * (`check-cortex-compliance`); fold it into `applySchema` when that file is split. No foreign keys on
 * purpose: a queued wake outlives a deleted worker.
 */
export function ensureQueuedWakesSchema(db: QueuedWakeDb): void {
  if (ensuredDbs.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS cortex_queued_wakes (
      wake_id   TEXT PRIMARY KEY,
      bot_id    TEXT    NOT NULL,
      source    TEXT    NOT NULL,
      content   TEXT    NOT NULL,
      meta      TEXT    NOT NULL DEFAULT '{}',
      queued_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queued_wakes_bot
      ON cortex_queued_wakes(bot_id, queued_at ASC);
  `);
  ensuredDbs.add(db);
}

function parseMeta(raw: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toRecord(row: QueuedWakeRow): QueuedWakeRecord {
  return {
    wakeId: row.wake_id,
    botId: row.bot_id,
    source: row.source === "peer" ? "peer" : row.source === "reflex" ? "reflex" : "worker",
    content: row.content,
    meta: parseMeta(row.meta),
    queuedAt: row.queued_at,
  };
}

/** Queue a wake. A repeated `wakeId` is ignored, so a retried delivery never queues twice. */
export function enqueueQueuedWake(db: QueuedWakeDb, wake: QueuedWakeRecord): void {
  ensureQueuedWakesSchema(db);
  db.prepare(
    `INSERT OR IGNORE INTO cortex_queued_wakes (wake_id, bot_id, source, content, meta, queued_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(wake.wakeId, wake.botId, wake.source, wake.content, JSON.stringify(wake.meta), wake.queuedAt);
}

/** Queued wakes for one Bot, oldest first; `source` narrows to one origin. */
export function listQueuedWakes(
  db: QueuedWakeDb,
  botId: string,
  source?: QueuedWakeSource,
): readonly QueuedWakeRecord[] {
  ensureQueuedWakesSchema(db);
  const rows = (
    source === undefined
      ? db
          .prepare(
            `SELECT wake_id, bot_id, source, content, meta, queued_at FROM cortex_queued_wakes
              WHERE bot_id = ? ORDER BY queued_at ASC, rowid ASC`,
          )
          .all(botId)
      : db
          .prepare(
            `SELECT wake_id, bot_id, source, content, meta, queued_at FROM cortex_queued_wakes
              WHERE bot_id = ? AND source = ? ORDER BY queued_at ASC, rowid ASC`,
          )
          .all(botId, source)
  ) as QueuedWakeRow[];
  return rows.map(toRecord);
}

/** Ids of every Bot that has at least one queued wake (used to drain on startup). */
export function listBotsWithQueuedWakes(db: QueuedWakeDb): readonly string[] {
  ensureQueuedWakesSchema(db);
  const rows = db
    .prepare("SELECT DISTINCT bot_id FROM cortex_queued_wakes ORDER BY bot_id ASC")
    .all() as Array<{ readonly bot_id: string }>;
  return rows.map((r) => r.bot_id);
}

/** Remove a wake once it was dispatched. Returns `true` when this call removed it. */
export function removeQueuedWake(db: QueuedWakeDb, wakeId: string): boolean {
  ensureQueuedWakesSchema(db);
  return db.prepare("DELETE FROM cortex_queued_wakes WHERE wake_id = ?").run(wakeId).changes === 1;
}
