/**
 * One Log (G8) Step 4: Cortex chat reads come unconditionally from the append-only
 * `session_entries` log and its derived `session_heads`, with zero fallback to `cortex_chat_turns`.
 *
 * Every `ChatTurnRow` field is projected losslessly from `session_entries`:
 *  - `id`: deterministic monotonic id derived from `session_entries.seq` (`seq * 2` for `turn`,
 *    `seq * 2 - 1` / `seq * 2` for `compact_boundary` virtual marker/summary rows);
 *  - `toolsUsed`: `TurnSessionEntry.toolsUsed` (with fallback to pre-Step-4 `traceMeta.toolsUsed`);
 *  - `trace`: full `StoredTurnTrace` from `traceMeta.traceJson` (with fallback to `minimalTraceOf`);
 *  - `content`: `traceMeta.rawContent` when display text differs from model history text;
 *  - compaction spend / context / compaction stats: `CompactBoundarySessionEntry.meta`.
 */
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  contentText,
  type CompactBoundarySessionEntry,
  type ReadMarkerSessionEntry,
  type SessionEntryMeta,
  type TurnSessionEntry,
} from "@reactive-agents/core";
import { cortexLog } from "../cortex-log.js";
import { readStoredCompaction, withTurnCompaction, type StoredTurnTrace } from "../services/chat-turn-trace.js";
import {
  COMPACTED_USER_MARKER,
  parseStoredContext,
  parseStoredTrace,
  type ChatSessionRow,
  type ChatSessionTotals,
  type ChatTurnRow,
  type StoredContext,
} from "./chat-queries.js";
import { backfillOneLog, logSlotsOf, oneLogMirrorFor, type LogSlot } from "./one-log-backfill.js";
import type { CortexDb } from "./toolset-queries.js";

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

/** Minimal trace fallback for pre-Step-4 entries that predated `traceMeta.traceJson`. */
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

function parseCompactionTrace(raw: string | undefined): StoredTurnTrace | undefined {
  if (!raw) return undefined;
  try {
    const compaction = readStoredCompaction(JSON.parse(raw) as unknown);
    return compaction ? withTurnCompaction(compaction) : undefined;
  } catch {
    return undefined;
  }
}

/** Project one chain slot to `ChatTurnRow` using `seq`-derived monotonic ids. */
function rowOfSlot(
  sessionId: string,
  slot: LogSlot,
  boundary: CompactBoundarySessionEntry | undefined,
  seqByEntryId: ReadonlyMap<string, number>,
): ChatTurnRow {
  const entry = slot.entry;
  if (entry === undefined) {
    const seq = boundary !== undefined ? (seqByEntryId.get(boundary.entryId) ?? 0) : 0;
    const meta = boundary?.meta;
    if (slot.role === "user") {
      const trace = parseCompactionTrace(metaStr(meta, "compactionJson"));
      return {
        id: metaNum(meta, "stableMarkerId") ?? Math.max(1, seq * 2 - 1),
        sessionId,
        role: "user",
        content: slot.virtualContent ?? COMPACTED_USER_MARKER,
        tokensUsed: 0,
        costUsd: 0,
        costKnown: true,
        ...(trace ? { trace } : {}),
        incomplete: false,
        ts: metaNum(meta, "markerTs") ?? boundary?.timestamp ?? 0,
      };
    }
    const context = parseStoredContext(metaStr(meta, "contextJson") ?? null);
    return {
      id: metaNum(meta, "stableSummaryId") ?? Math.max(1, seq * 2),
      sessionId,
      role: "assistant",
      content: slot.virtualContent ?? boundary?.summary ?? "",
      tokensUsed: metaNum(meta, "tokensUsed") ?? 0,
      costUsd: metaNum(meta, "costUsd") ?? 0,
      costKnown: meta?.["costKnown"] !== false,
      ...(context ? { context } : {}),
      incomplete: false,
      ts: metaNum(meta, "summaryTs") ?? boundary?.timestamp ?? 0,
    };
  }
  const seq = seqByEntryId.get(entry.entryId) ?? 0;
  return rowOfEntry(sessionId, entry, Math.max(1, seq * 2));
}

function rowOfEntry(sessionId: string, entry: TurnSessionEntry, id: number): ChatTurnRow {
  const meta = entry.traceMeta;
  const text = contentText(entry.content);
  const rawContent = metaStr(meta, "rawContent");
  const toolsMeta = metaStr(meta, "toolsUsed");
  const toolsUsed =
    entry.toolsUsed !== undefined && entry.toolsUsed.length > 0
      ? [...entry.toolsUsed]
      : toolsMeta !== undefined && toolsMeta !== ""
        ? toolsMeta.split(",")
        : undefined;
  const traceJson = metaStr(meta, "traceJson");
  const trace = (traceJson !== undefined ? parseStoredTrace(traceJson) : undefined) ?? minimalTraceOf(meta);
  const context = storedContextOf(entry.context);
  const continuedFrom = trace?.continuedFrom ?? metaStr(meta, "continuedFrom");
  const tokensUsed = metaNum(meta, "tokensUsed") ?? ((entry.inputTokens ?? 0) + (entry.outputTokens ?? 0));
  return {
    id,
    sessionId,
    role: entry.role,
    content: rawContent ?? text,
    tokensUsed,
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

/** Read a session's transcript unconditionally from `session_entries`. */
export function readChatTurns(db: CortexDb, sessionId: string): ChatTurnRow[] {
  const mirror = oneLogMirrorFor(db);
  const chain = mirror.chain(sessionId);
  const slots = logSlotsOf(chain);
  if (slots.length === 0) return [];
  const seqRows = db
    .prepare(`SELECT entry_id, seq FROM session_entries WHERE session_id = ?`)
    .all(sessionId) as Array<{ entry_id: string; seq: number }>;
  const seqByEntryId = new Map(seqRows.map((r) => [r.entry_id, r.seq] as const));

  // Identify surviving turns targeted by an append-only `branch_head` rewind marker (zero new tables).
  const branchHeadParents = db
    .prepare(`SELECT parent_entry_id FROM session_entries WHERE session_id = ? AND kind = 'branch_head' AND parent_entry_id IS NOT NULL`)
    .all(sessionId) as Array<{ parent_entry_id: string }>;
  const rewoundSlots = new Set<number>();
  if (branchHeadParents.length > 0) {
    const chainIdxById = new Map(chain.map((e, idx) => [e.entryId, idx] as const));
    for (const row of branchHeadParents) {
      const targetIdx = chainIdxById.get(row.parent_entry_id);
      if (targetIdx === undefined) continue;
      let slotIdx = -1;
      for (let i = 0; i < slots.length; i++) {
        if (slots[i]!.chainIdx <= targetIdx) slotIdx = i;
        else break;
      }
      if (slotIdx >= 0) rewoundSlots.add(slotIdx);
    }
  }

  return slots.map((slot, idx) => {
    const raw = chain[slot.chainIdx];
    const boundary = raw?.kind === "compact_boundary" ? raw : undefined;
    const projected = rowOfSlot(sessionId, slot, boundary, seqByEntryId);
    return rewoundSlots.has(idx) ? { ...projected, rewoundHere: true } : projected;
  });
}

/** Read a session's token/cost totals from `session_heads` + active `session_entries`. */
export function readChatSessionTotals(db: CortexDb, sessionId: string): ChatSessionTotals {
  const mirror = oneLogMirrorFor(db);
  const rows = readChatTurns(db, sessionId);
  const heads = db
    .prepare(`SELECT tokens_in, tokens_out, cost_usd, cost_known FROM session_heads WHERE session_id = ?`)
    .get(sessionId) as HeadsDbRow | null | undefined;
  const compacted = logSlotsOf(mirror.chain(sessionId)).some((s) => s.entry === undefined);
  const sum = (f: (r: ChatTurnRow) => number): number => rows.reduce((acc, r) => acc + f(r), 0);
  // Compaction drops collapsed token splits and re-appends the kept tail after the boundary: sum projected rows.
  const useHeads = heads !== null && heads !== undefined && !compacted;
  return {
    tokens: sum((r) => r.tokensUsed),
    tokensIn: useHeads ? heads.tokens_in : sum((r) => r.tokensIn ?? 0),
    tokensOut: useHeads ? heads.tokens_out : sum((r) => r.tokensOut ?? 0),
    splitComplete: !rows.some((r) => r.role === "assistant" && r.tokensUsed > 0 && (r.tokensIn === undefined || r.tokensOut === undefined)),
    costUsd: useHeads ? heads.cost_usd : sum((r) => r.costUsd),
    costKnown: useHeads ? heads.cost_known !== 0 : rows.every((r) => r.costKnown),
  };
}

/** Enrich sidebar session rows with `unreadCount` from `session_heads`. */
export function enrichSessionsWithUnread(db: CortexDb, rows: ChatSessionRow[]): ChatSessionRow[] {
  oneLogMirrorFor(db);
  const unread = new Map(
    (db.prepare(`SELECT session_id, unread_count FROM session_heads`).all() as Array<{ session_id: string; unread_count: number }>).map(
      (r) => [r.session_id, r.unread_count] as const,
    ),
  );
  return rows.map((r) => ({ ...r, unreadCount: unread.get(r.sessionId) ?? 0 }));
}

/**
 * Mark everything logged so far in `sessionId` as read: appends a `read_marker`, which the log's own
 * write path projects into `session_heads.unread_count = 0`.
 */
export function markRead(db: CortexDb, sessionId: string): ReadMarkerSessionEntry {
  return oneLogMirrorFor(db).markRead(sessionId);
}

/**
 * Server start-up for One Log: backfill the log from read-only legacy `cortex_chat_turns` once,
 * then keep one pre-cutover copy of a non-empty database. Logs what it did.
 */
export function startOneLog(db: CortexDb, dbPath: string): void {
  const oneLog = backfillOneLog(db, { dbPath });
  if (oneLog.status !== "already-backfilled") cortexLog("info", "storage", `one-log backfill: ${oneLog.status}`, { ...oneLog });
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
