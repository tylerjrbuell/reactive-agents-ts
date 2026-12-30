/**
 * One Log (G8) Step 3: Cortex chat reads come from the append-only `session_entries` log and its
 * derived `session_heads`, behind `CORTEX_ONE_LOG_READS` (default on; `"0"` is the instant rollback
 * to the legacy tables). Dual-write (`one-log-backfill.ts`) stays active in both modes, so flipping
 * the flag never loses data. The seam is `ChatLogReader` in `chat-queries.ts`: `getChatTurns`,
 * `getChatSessionTotals` and `listChatSessions` consult the reader registered for the database, so no
 * call site changes.
 *
 * The log carries the lossless turn facts (role, text, tokens, cost, provider/model, context,
 * `traceMeta`). It does not carry the full `StoredTurnTrace` (thinking, tool detail) nor the
 * compaction rows' own spend; those are enriched from the legacy row that sits in the same slot
 * until Step 4 moves them. Step 4 deletes this enrichment with the legacy tables.
 */
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { contentText, type ReadMarkerSessionEntry, type SessionEntryMeta, type TurnSessionEntry } from "@reactive-agents/core";
import { cortexLog } from "../cortex-log.js";
import { cortexEnv } from "../env-config.js";
import type { StoredTurnTrace } from "../services/chat-turn-trace.js";
import {
  getLegacyChatTurns,
  setChatLogReader,
  type ChatLogReader,
  type ChatSessionRow,
  type ChatSessionTotals,
  type ChatTurnRow,
  type StoredContext,
} from "./chat-queries.js";
import { backfillOneLog, logContentOf, logSlotsOf, oneLogMirrorFor, type LogSlot, type OneLogMirror } from "./one-log-backfill.js";
import type { CortexDb } from "./toolset-queries.js";

/** True unless `CORTEX_ONE_LOG_READS` is `"0"` (the rollback switch). Read on every call. */
export function isOneLogReadsEnabled(): boolean {
  return cortexEnv().oneLogReads;
}

const metaNum = (m: SessionEntryMeta | undefined, k: string): number | undefined => (typeof m?.[k] === "number" ? (m[k] as number) : undefined);
const metaStr = (m: SessionEntryMeta | undefined, k: string): string | undefined => (typeof m?.[k] === "string" ? (m[k] as string) : undefined);

const LEVELS: readonly string[] = ["low", "medium", "high", "critical"];

/** Inverse of `contextMetaOf` (one-log-backfill.ts). */
function storedContextOf(meta: SessionEntryMeta | undefined): StoredContext | undefined {
  const tokensUsed = metaNum(meta, "tokensUsed");
  if (meta === undefined || tokensUsed === undefined) return undefined;
  const out: StoredContext = { tokensUsed };
  const windowTokens = metaNum(meta, "windowTokens");
  const utilizationPct = metaNum(meta, "utilizationPct");
  const level = metaStr(meta, "level");
  if (windowTokens !== undefined) out.windowTokens = windowTokens;
  if (utilizationPct !== undefined) out.utilizationPct = utilizationPct;
  if (level !== undefined && LEVELS.includes(level)) out.level = level as NonNullable<StoredContext["level"]>;
  if (meta["estimated"] === true) out.estimated = true;
  if (meta["windowEstimated"] === true) out.windowEstimated = true;
  return out;
}

/** The facts of the legacy trace that `traceMetaOf` keeps in the log, as a minimal trace. */
function minimalTraceOf(meta: SessionEntryMeta | undefined): StoredTurnTrace | undefined {
  const strategy = metaStr(meta, "strategy");
  const durationMs = metaNum(meta, "durationMs");
  const iterations = metaNum(meta, "iterations");
  const maxIterations = metaNum(meta, "maxIterations");
  if (strategy === undefined && durationMs === undefined && iterations === undefined) return undefined;
  return {
    reasoningSteps: [],
    toolCalls: [],
    ...(strategy !== undefined ? { strategy } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(iterations !== undefined ? { iterations } : {}),
    ...(iterations !== undefined && maxIterations !== undefined ? { maxIterations } : {}),
  };
}

/** Project one chain slot to the legacy row shape; `legacy` is the row in the same slot (rich-field enrichment only). */
function rowOfSlot(sessionId: string, slot: LogSlot, legacy: ChatTurnRow | undefined, boundaryTs: number | undefined): ChatTurnRow {
  const entry = slot.entry;
  if (entry === undefined) {
    // The two compaction rows are not log entries: their spend, context and trace come from the legacy slot.
    return {
      id: legacy?.id ?? 0, sessionId, role: slot.role, content: slot.virtualContent ?? "",
      tokensUsed: legacy?.tokensUsed ?? 0, costUsd: legacy?.costUsd ?? 0, costKnown: legacy?.costKnown ?? true,
      ...(legacy?.context ? { context: legacy.context } : {}),
      ...(legacy?.trace ? { trace: legacy.trace } : {}),
      incomplete: false, ts: legacy?.ts ?? 0,
    };
  }
  const row = rowOfEntry(sessionId, entry, legacy);
  // Compaction clears the context reading of every kept row (it describes pre-compaction history), and the
  // log keeps the original: while a boundary is active the legacy slot is the authority for the reading.
  if (boundaryTs === undefined || legacy === undefined || legacy.role !== entry.role) return row;
  const { context: _logged, ...rest } = row;
  return legacy.context !== undefined ? { ...rest, context: legacy.context } : rest;
}

function rowOfEntry(sessionId: string, entry: TurnSessionEntry, legacy: ChatTurnRow | undefined): ChatTurnRow {
  const meta = entry.traceMeta;
  const text = contentText(entry.content);
  const sameSlot = legacy !== undefined && legacy.role === entry.role && logContentOf(legacy) === text ? legacy : undefined;
  const toolsMeta = metaStr(meta, "toolsUsed");
  const toolsUsed = sameSlot?.toolsUsed ?? (toolsMeta !== undefined && toolsMeta !== "" ? toolsMeta.split(",") : undefined);
  const trace = sameSlot?.trace ?? minimalTraceOf(meta);
  const context = storedContextOf(entry.context);
  const continuedFrom = metaStr(meta, "continuedFrom");
  const legacyId = sameSlot?.id ?? metaNum(meta, "legacyTurnId") ?? 0;
  return {
    id: legacyId,
    sessionId,
    role: entry.role,
    content: sameSlot?.content ?? text,
    tokensUsed: metaNum(meta, "tokensUsed") ?? 0,
    ...(entry.inputTokens !== undefined ? { tokensIn: entry.inputTokens } : {}),
    ...(entry.outputTokens !== undefined ? { tokensOut: entry.outputTokens } : {}),
    ...(toolsUsed !== undefined && toolsUsed.length > 0 ? { toolsUsed } : {}),
    ...(trace ? { trace } : {}),
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    costUsd: entry.costUsd ?? 0,
    costKnown: entry.costKnown ?? true,
    ...(entry.runId ? { runId: entry.runId } : {}),
    ...(continuedFrom ? { continuedFrom } : {}),
    ...(context ? { context } : {}),
    incomplete: meta?.["incomplete"] === true,
    ts: entry.timestamp,
  };
}

interface HeadsDbRow {
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly cost_usd: number;
  readonly cost_known: number;
}

/** The reader behind {@link registerOneLogReader}: turns from the active chain, totals and unread from `session_heads`. */
class OneLogReader implements ChatLogReader {
  constructor(private readonly db: CortexDb, private readonly mirror: OneLogMirror) {}

  active(): boolean { return isOneLogReadsEnabled(); }

  turns(sessionId: string): ChatTurnRow[] {
    const slots = logSlotsOf(this.mirror.chain(sessionId));
    // A session the log has not seen yet (mirror failed, backfill pending) still reads from its legacy rows.
    if (slots.length === 0) return getLegacyChatTurns(this.db, sessionId);
    const legacy = getLegacyChatTurns(this.db, sessionId);
    const byId = new Map(legacy.map((r) => [r.id, r] as const));
    const boundary = this.mirror.chain(sessionId).filter((e) => e.kind === "compact_boundary").pop();
    return slots.map((slot, j) => {
      const positional = legacy[j];
      const byMeta = slot.entry !== undefined ? byId.get(metaNum(slot.entry.traceMeta, "legacyTurnId") ?? -1) : undefined;
      return rowOfSlot(sessionId, slot, positional?.role === slot.role ? positional : byMeta, boundary?.timestamp);
    });
  }

  totals(sessionId: string): ChatSessionTotals {
    const rows = this.turns(sessionId);
    const heads = this.db.prepare(`SELECT tokens_in, tokens_out, cost_usd, cost_known FROM session_heads WHERE session_id = ?`).get(sessionId) as HeadsDbRow | null | undefined;
    const compacted = logSlotsOf(this.mirror.chain(sessionId)).some((s) => s.entry === undefined);
    const sum = (f: (r: ChatTurnRow) => number): number => rows.reduce((acc, r) => acc + f(r), 0);
    // A compaction row drops the collapsed rows' token split, so only an uncompacted session reads its split from the heads.
    const useHeads = heads !== null && heads !== undefined && !compacted;
    // Compaction re-appends the kept tail after its boundary, so the heads count it twice: a compacted session sums its projected rows.
    return {
      tokens: sum((r) => r.tokensUsed),
      tokensIn: useHeads ? heads.tokens_in : sum((r) => r.tokensIn ?? 0),
      tokensOut: useHeads ? heads.tokens_out : sum((r) => r.tokensOut ?? 0),
      splitComplete: !rows.some((r) => r.role === "assistant" && r.tokensUsed > 0 && (r.tokensIn === undefined || r.tokensOut === undefined)),
      costUsd: useHeads ? heads.cost_usd : sum((r) => r.costUsd),
      costKnown: useHeads ? heads.cost_known !== 0 : rows.every((r) => r.costKnown),
    };
  }

  sessions(rows: ChatSessionRow[]): ChatSessionRow[] {
    const unread = new Map(
      (this.db.prepare(`SELECT session_id, unread_count FROM session_heads`).all() as Array<{ session_id: string; unread_count: number }>).map((r) => [r.session_id, r.unread_count] as const),
    );
    return rows.map((r) => ({ ...r, unreadCount: unread.get(r.sessionId) ?? 0 }));
  }
}

/** Register the One Log reader for `db` (called where the dual-write mirror is registered). */
export function registerOneLogReader(db: CortexDb, mirror: OneLogMirror): void {
  setChatLogReader(db, new OneLogReader(db, mirror));
}

/**
 * Mark everything logged so far in `sessionId` as read: appends a `read_marker`, which the log's own
 * write path projects into `session_heads.unread_count = 0`.
 */
export function markRead(db: CortexDb, sessionId: string): ReadMarkerSessionEntry {
  return oneLogMirrorFor(db).markRead(sessionId);
}

/**
 * Server start-up for One Log: backfill the log from legacy rows once, then (reads on) keep one
 * pre-cutover copy of a non-empty database. Logs what it did.
 */
export function startOneLog(db: CortexDb, dbPath: string): void {
  const oneLog = backfillOneLog(db, { dbPath });
  if (oneLog.status !== "already-backfilled") cortexLog("info", "storage", `one-log backfill: ${oneLog.status}`, { ...oneLog });
  if (!isOneLogReadsEnabled()) return;
  const preBackup = ensurePreOneLogBackup(db, dbPath);
  if (preBackup.status === "created" || preBackup.status === "failed") cortexLog("info", "storage", `one-log pre-cutover backup: ${preBackup.status}`, { ...preBackup });
}

/** Name of the marker row in `one_log_migrations` recording the pre-cutover backup. */
export const ONE_LOG_PRE_BACKUP_MARKER = "one-log-step3-prebackup";

/** Outcome of {@link ensurePreOneLogBackup}. */
export interface PreOneLogBackupResult {
  readonly status: "created" | "skipped-memory" | "skipped-empty" | "skipped-exists" | "failed";
  readonly path?: string;
  readonly error?: string;
}

/**
 * Take `<db>.pre-onelog-<timestamp>.bak` (a consistent `VACUUM INTO` copy) once, before the first
 * read-cutover on a database that holds chat history. Idempotent: skipped for `:memory:`, for an empty
 * database, when a `<db>.pre-onelog-*.bak` already exists, or when the marker row says it was taken.
 */
export function ensurePreOneLogBackup(db: CortexDb, dbPath: string, now: () => number = Date.now): PreOneLogBackupResult {
  if (dbPath === ":memory:" || dbPath === "") return { status: "skipped-memory" };
  db.exec(`CREATE TABLE IF NOT EXISTS one_log_migrations (name TEXT PRIMARY KEY, completed_at INTEGER NOT NULL, detail TEXT)`);
  if (db.prepare(`SELECT 1 AS x FROM one_log_migrations WHERE name = ?`).get(ONE_LOG_PRE_BACKUP_MARKER) != null) return { status: "skipped-exists" };
  const prefix = `${basename(dbPath)}.pre-onelog-`;
  const dir = dirname(dbPath);
  if (existsSync(dir) && readdirSync(dir).some((f) => f.startsWith(prefix) && f.endsWith(".bak"))) return { status: "skipped-exists" };
  const hasRows = (table: string): boolean => {
    const exists = db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) != null;
    return exists && db.prepare(`SELECT 1 AS x FROM ${table} LIMIT 1`).get() != null;
  };
  if (!hasRows("cortex_chat_turns") && !hasRows("session_entries")) return { status: "skipped-empty" };
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const path = `${dbPath}.pre-onelog-${stamp}.bak`;
  try {
    db.prepare("VACUUM INTO ?").run(path);
  } catch (e) {
    const error = e instanceof Object && "message" in e ? String(e.message) : String(e);
    cortexLog("warn", "one-log", "pre-cutover backup failed", { error, path });
    return { status: "failed", error };
  }
  db.prepare(`INSERT OR REPLACE INTO one_log_migrations (name, completed_at, detail) VALUES (?, ?, ?)`).run(ONE_LOG_PRE_BACKUP_MARKER, now(), path);
  return { status: "created", path };
}
