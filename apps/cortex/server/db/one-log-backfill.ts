/**
 * One Log (G8) Step 2a: dual-write mirror + one-time backfill.
 *
 * `cortex_chat_turns` stays the read source until Step 2b. Until then every legacy chat-history
 * mutation is mirrored into the append-only `session_entries` log (and, through the log's own
 * write path, the derived `session_heads`):
 *
 *  - an inserted row        -> one `turn` entry carrying provider / model / cost / context / traceMeta;
 *  - a rewind               -> a `branch_head` marker pointing at the surviving entry (nothing deleted);
 *  - a summary edit         -> a replacement `compact_boundary` (+ the kept tail re-appended);
 *  - a read                 -> a `read_marker`.
 *
 * Nothing here updates or deletes a log row: corrections are new entries. `backfillOneLog` brings a
 * database written by an older build to the same state, once, behind a completion marker.
 */
import { Effect } from "effect";
import {
  contentText,
  extractSessionEntryChain,
  generateSessionEntryId,
  type BranchHeadSessionEntry,
  type CompactBoundarySessionEntry,
  type ReadMarkerSessionEntry,
  type SessionEntry,
  type SessionEntryMeta,
  type TurnSessionEntry,
} from "@reactive-agents/core";
import { cloneForkedChain, initSessionEntrySchema, makeSessionEntryStore, type SessionEntryStore } from "@reactive-agents/runtime";
import { cortexLog } from "../cortex-log.js";
import { asDatabaseLike } from "../services/chat-durable-session.js";
import { historyContentOf } from "../services/chat-turn-trace.js";
import {
  COMPACTED_USER_MARKER,
  getLegacyChatTurns,
  setChatLogMirror,
  type ChatLogMirror,
  type ChatTurnRow,
} from "./chat-queries.js";
import { registerOneLogReader } from "./one-log-reads.js";
import type { CortexDb } from "./toolset-queries.js";

/** What {@link OneLogMirror.reconcile} did to bring a session's log in line with its legacy rows. */
export type ReconcileOutcome = "unchanged" | "extended" | "rewound" | "enriched" | "rewritten";

/** One position of a session's legacy transcript as the log projects it. */
export interface LogSlot {
  readonly role: "user" | "assistant";
  /** The chain entry behind a real turn slot; absent for the two virtual compaction rows. */
  readonly entry?: TurnSessionEntry;
  /** Index of the slot's entry (or of the governing `compact_boundary`) in the chain. */
  readonly chainIdx: number;
  /** Text of a virtual compaction row. */
  readonly virtualContent?: string;
}

/**
 * Project an active chain to the legacy transcript shape: after the latest `compact_boundary` the
 * legacy table holds a marker row and a summary row followed by the kept turns; before any
 * boundary it holds one row per `turn` entry.
 */
export function logSlotsOf(chain: readonly SessionEntry[]): readonly LogSlot[] {
  let bi = -1;
  chain.forEach((e, i) => { if (e.kind === "compact_boundary") bi = i; });
  const slots: LogSlot[] = [];
  const boundary = bi >= 0 ? chain[bi] : undefined;
  if (boundary?.kind === "compact_boundary") {
    slots.push({ role: "user", chainIdx: bi, virtualContent: COMPACTED_USER_MARKER });
    slots.push({ role: "assistant", chainIdx: bi, virtualContent: boundary.summary });
  }
  for (let i = bi + 1; i < chain.length; i++) {
    const e = chain[i]!;
    if (e.kind === "turn") slots.push({ role: e.role, entry: e, chainIdx: i });
  }
  return slots;
}

/** The text a legacy row contributes to model history (what the log stores as the turn's content). */
export const logContentOf = (row: ChatTurnRow): string =>
  row.role === "assistant" ? historyContentOf(row) : row.content;

const finiteInt = (n: number | undefined): number | undefined => (typeof n === "number" && Number.isFinite(n) ? Math.trunc(n) : undefined);

/** Flat string/number/boolean facts of the legacy trace and row that the log keeps beside the turn. */
export function traceMetaOf(row: ChatTurnRow): SessionEntryMeta {
  const meta: Record<string, string | number | boolean> = { legacyTurnId: row.id, tokensUsed: row.tokensUsed };
  if (row.incomplete === true) meta.incomplete = true;
  if (row.toolsUsed !== undefined && row.toolsUsed.length > 0) meta.toolsUsed = row.toolsUsed.join(",");
  const t = row.trace;
  if (t?.strategy) meta.strategy = t.strategy;
  if (typeof t?.durationMs === "number") meta.durationMs = t.durationMs;
  if (typeof t?.iterations === "number") meta.iterations = t.iterations;
  if (typeof t?.maxIterations === "number") meta.maxIterations = t.maxIterations;
  if (row.continuedFrom) meta.continuedFrom = row.continuedFrom;
  const o = t?.outcome;
  if (o !== undefined) {
    meta.outcomeSuccess = o.success;
    if (o.ending) meta.outcomeEnding = o.ending;
    if (o.terminatedBy) meta.outcomeTerminatedBy = o.terminatedBy;
    if (o.interruptedBy) meta.outcomeInterruptedBy = o.interruptedBy;
    if (o.userInterrupt) meta.outcomeUserInterrupt = o.userInterrupt;
  }
  return meta;
}

function contextMetaOf(row: ChatTurnRow): SessionEntryMeta | undefined {
  const c = row.context;
  if (c === undefined) return undefined;
  const meta: Record<string, string | number | boolean> = { tokensUsed: c.tokensUsed };
  if (c.windowTokens !== undefined) meta.windowTokens = c.windowTokens;
  if (c.utilizationPct !== undefined) meta.utilizationPct = c.utilizationPct;
  if (c.level !== undefined) meta.level = c.level;
  if (c.estimated === true) meta.estimated = true;
  if (c.windowEstimated === true) meta.windowEstimated = true;
  return meta;
}

/** The lossless `turn` entry for one legacy row. */
export function turnEntryOfRow(row: ChatTurnRow, parentEntryId: string | null, entryId: string = generateSessionEntryId()): TurnSessionEntry {
  const failed = row.trace?.outcome?.success === false;
  const inputTokens = finiteInt(row.tokensIn);
  const outputTokens = finiteInt(row.tokensOut);
  const context = contextMetaOf(row);
  const assistant = row.role === "assistant";
  return {
    entryId, parentEntryId, sessionId: row.sessionId,
    ...(row.runId ? { runId: row.runId } : {}),
    timestamp: row.ts, kind: "turn", role: row.role, content: logContentOf(row),
    ...(assistant ? { groundedIds: row.trace?.groundedIds ? [...row.trace.groundedIds] : [] } : {}),
    ...(failed ? { failed: true, ...(row.trace?.outcome?.error ? { error: row.trace.outcome.error } : {}) } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(row.provider ? { provider: row.provider } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(assistant || row.costUsd !== 0 || !row.costKnown ? { costUsd: row.costUsd, costKnown: row.costKnown } : {}),
    ...(context !== undefined ? { context } : {}),
    traceMeta: traceMetaOf(row),
  };
}

const isMirrored = (e: TurnSessionEntry): boolean => e.traceMeta?.tokensUsed !== undefined;

interface StagedTurn {
  readonly entries: readonly SessionEntry[];
  readonly assistantIdx: number;
  /** Index of the next staged entry to write (0 = nothing written, 1 = the user turn is in the log). */
  cursor: number;
}

/**
 * The dual-write mirror for one Cortex database. `CortexDurableChatStore.recordCompletedTurn`
 * stages its structured entries (user turn, tool calls/results, assistant turn); the legacy
 * `appendChatTurn` that follows hands over the row's provider / model / cost / context, and the
 * mirror then appends each staged entry once with that metadata merged in. Rows that no durable
 * record preceded (workers, failed turns, goal segments) are appended directly.
 */
export class OneLogMirror implements ChatLogMirror {
  private readonly staged = new Map<string, StagedTurn>();
  private readonly forkClones = new Map<string, readonly TurnSessionEntry[]>();

  constructor(
    readonly db: CortexDb,
    readonly store: SessionEntryStore,
  ) {}

  private append(entry: SessionEntry): void { Effect.runSync(this.store.appendSessionEntry(entry)); }
  private log(sessionId: string): readonly SessionEntry[] { return Effect.runSync(this.store.listSessionEntries(sessionId)); }
  /** Active chain of the session (honours `branch_head`). */
  chain(sessionId: string): readonly SessionEntry[] { return extractSessionEntryChain(this.log(sessionId)); }
  private headOf(chain: readonly SessionEntry[]): string | null { return chain.length > 0 ? chain[chain.length - 1]!.entryId : null; }
  private branchHead(sessionId: string, parentEntryId: string | null): void {
    const marker: BranchHeadSessionEntry = { entryId: generateSessionEntryId(), parentEntryId, sessionId, timestamp: Date.now(), kind: "branch_head" };
    this.append(marker);
  }

  /** Hold a durable turn's entries until its legacy rows arrive (see class doc). */
  stage(sessionId: string, entries: readonly SessionEntry[], assistantIdx: number): void {
    this.flush(sessionId);
    this.staged.set(sessionId, { entries, assistantIdx, cursor: 0 });
  }

  /** Append whatever is still staged for `sessionId` exactly as recorded (no legacy row claimed it). */
  flush(sessionId: string): void {
    const st = this.staged.get(sessionId);
    if (st === undefined) return;
    this.staged.delete(sessionId);
    for (let i = st.cursor; i < st.entries.length; i++) this.append(st.entries[i]!);
  }

  /** Entries cloned into `targetSessionId` by a fork: legacy rows the caller re-inserts for them are already mirrored. */
  noteFork(targetSessionId: string, cloned: readonly SessionEntry[]): void {
    this.forkClones.set(targetSessionId, cloned.filter((e): e is TurnSessionEntry => e.kind === "turn"));
  }

  turnAppended(row: ChatTurnRow): void {
    const sid = row.sessionId;
    const st = this.staged.get(sid);
    if (st !== undefined) {
      if (row.role === "user" && st.cursor === 0) {
        this.append(this.merged(st.entries[0]!, row));
        st.cursor = 1;
        return;
      }
      if (row.role === "assistant" && st.cursor >= 1) {
        for (let i = st.cursor; i < st.entries.length; i++) this.append(i === st.assistantIdx ? this.merged(st.entries[i]!, row) : st.entries[i]!);
        this.staged.delete(sid);
        return;
      }
      this.flush(sid);
    }
    const legacyCount = (this.db.prepare(`SELECT COUNT(*) AS n FROM cortex_chat_turns WHERE session_id = ? AND id <= ?`).get(sid, row.id) as { n: number }).n;
    const clones = this.forkClones.get(sid);
    if (clones !== undefined) {
      const clone = clones[legacyCount - 1];
      if (clone !== undefined && clone.role === row.role && contentText(clone.content) === logContentOf(row)) return;
      if (legacyCount > clones.length) this.forkClones.delete(sid);
    }
    const chain = this.chain(sid);
    if (logSlotsOf(chain).length !== legacyCount - 1) {
      this.reconcile(sid);
      return;
    }
    this.append(turnEntryOfRow(row, this.headOf(chain)));
  }

  /** Staged structured entry + the legacy row's lossless metadata (legacy is authoritative for tokens, cost, context). */
  private merged(entry: SessionEntry, row: ChatTurnRow): SessionEntry {
    if (entry.kind !== "turn") return entry;
    const base = turnEntryOfRow(row, entry.parentEntryId, entry.entryId);
    return {
      ...base,
      timestamp: entry.timestamp,
      content: entry.content,
      ...(entry.role === "assistant" && entry.runId !== undefined ? { runId: entry.runId } : {}),
      ...(entry.groundedIds !== undefined ? { groundedIds: entry.groundedIds } : {}),
      ...(entry.cacheReadTokens !== undefined ? { cacheReadTokens: entry.cacheReadTokens } : {}),
      ...(entry.cacheCreationTokens !== undefined ? { cacheCreationTokens: entry.cacheCreationTokens } : {}),
      ...(entry.failed ? { failed: true, ...(entry.error !== undefined ? { error: entry.error } : base.error !== undefined ? { error: base.error } : {}) } : {}),
    };
  }

  turnsRewound(sessionId: string): void {
    this.flush(sessionId);
    this.reconcile(sessionId);
  }

  /** Replace the active compaction summary: a new `compact_boundary` with the kept tail re-appended after it. */
  summaryEdited(sessionId: string, content: string): void {
    this.flush(sessionId);
    const chain = this.chain(sessionId);
    let bi = -1;
    chain.forEach((e, i) => { if (e.kind === "compact_boundary") bi = i; });
    const old = chain[bi];
    if (old?.kind !== "compact_boundary" || old.summary === content) return;
    const next: CompactBoundarySessionEntry = { ...old, entryId: generateSessionEntryId(), parentEntryId: this.headOf(chain), summary: content, timestamp: Date.now() };
    this.append(next);
    let prev = next.entryId;
    for (const entry of chain.slice(bi + 1)) {
      const id = generateSessionEntryId();
      this.append({ ...entry, entryId: id, parentEntryId: prev });
      prev = id;
    }
  }

  /** Append a `read_marker` at the log's current end (everything so far has been read). */
  markRead(sessionId: string): ReadMarkerSessionEntry {
    this.flush(sessionId);
    const row = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS last FROM session_entries WHERE session_id = ?`).get(sessionId) as { last: number };
    const marker: ReadMarkerSessionEntry = {
      entryId: generateSessionEntryId(), parentEntryId: this.headOf(this.chain(sessionId)), sessionId,
      timestamp: Date.now(), kind: "read_marker", lastReadSeq: row.last,
    };
    this.append(marker);
    return marker;
  }

  /**
   * Bring the session's log in line with its legacy rows using only appends: new rows extend the
   * chain, removed rows move the head back with a `branch_head`, content that cannot be aligned is
   * re-appended from the legacy rows, and turns that lack lossless metadata are re-appended enriched
   * (tool entries and sticky snapshots carried over).
   */
  reconcile(sessionId: string): ReconcileOutcome {
    const legacy = getLegacyChatTurns(this.db, sessionId);
    let chain = this.chain(sessionId);
    let slots = logSlotsOf(chain);
    let k = 0;
    while (k < Math.min(legacy.length, slots.length) && this.slotMatches(legacy[k]!, slots[k]!)) k++;
    let outcome: ReconcileOutcome = "unchanged";
    if (k < legacy.length && k < slots.length) return this.rewrite(sessionId, legacy);
    if (k === legacy.length && slots.length > k) {
      const cut = slots[k]!;
      if (cut.entry === undefined) return this.rewrite(sessionId, legacy);
      this.branchHead(sessionId, cut.chainIdx > 0 ? chain[cut.chainIdx - 1]!.entryId : null);
      outcome = "rewound";
    } else if (legacy.length > k) {
      let parent = this.headOf(chain);
      for (const row of legacy.slice(k)) {
        const entry = turnEntryOfRow(row, parent);
        this.append(entry);
        parent = entry.entryId;
      }
      outcome = "extended";
    }
    chain = this.chain(sessionId);
    slots = logSlotsOf(chain);
    if (slots.some((s) => s.entry !== undefined && !isMirrored(s.entry))) {
      this.enrich(sessionId, chain, slots, legacy);
      return "enriched";
    }
    return outcome;
  }

  private slotMatches(row: ChatTurnRow, slot: LogSlot): boolean {
    if (row.role !== slot.role) return false;
    return (slot.entry !== undefined ? contentText(slot.entry.content) : slot.virtualContent) === logContentOf(row);
  }

  /** Reset the chain (`branch_head` to empty, sticky snapshot kept) and re-append every legacy row. */
  private rewrite(sessionId: string, legacy: readonly ChatTurnRow[]): ReconcileOutcome {
    this.branchHead(sessionId, null);
    let parent: string | null = null;
    for (const row of legacy) {
      const entry = turnEntryOfRow(row, parent);
      this.append(entry);
      parent = entry.entryId;
    }
    return "rewritten";
  }

  /** Re-append the chain under fresh ids with each turn rebuilt from its legacy row. */
  private enrich(sessionId: string, chain: readonly SessionEntry[], slots: readonly LogSlot[], legacy: readonly ChatTurnRow[]): void {
    const rowByChainIdx = new Map<number, ChatTurnRow>();
    slots.forEach((s, j) => { if (s.entry !== undefined && legacy[j] !== undefined) rowByChainIdx.set(s.chainIdx, legacy[j]!); });
    const cloned = cloneForkedChain(chain, sessionId);
    this.branchHead(sessionId, null);
    cloned.forEach((c, i) => {
      const orig = chain[i]!;
      const row = rowByChainIdx.get(i);
      if (orig.kind !== "turn" || row === undefined) { this.append(c); return; }
      this.append({
        ...turnEntryOfRow(row, c.parentEntryId, c.entryId),
        timestamp: orig.timestamp,
        content: orig.content,
        ...(orig.groundedIds !== undefined ? { groundedIds: orig.groundedIds } : {}),
        ...(orig.cacheReadTokens !== undefined ? { cacheReadTokens: orig.cacheReadTokens } : {}),
        ...(orig.cacheCreationTokens !== undefined ? { cacheCreationTokens: orig.cacheCreationTokens } : {}),
      });
    });
  }

  /** Assert the reconciled head after a resync (rewind / summary edit): a no-op `branch_head` at the current head. */
  assertHead(sessionId: string): void {
    this.branchHead(sessionId, this.headOf(this.chain(sessionId)));
  }
}

const mirrors = new WeakMap<object, OneLogMirror>();

/** The (single) mirror of `db`: creates the log tables, registers it with the legacy chat queries. */
export function oneLogMirrorFor(db: CortexDb): OneLogMirror {
  const known = mirrors.get(db);
  if (known !== undefined) return known;
  const dbLike = asDatabaseLike(db);
  initSessionEntrySchema(dbLike);
  const mirror = new OneLogMirror(db, makeSessionEntryStore(dbLike));
  mirrors.set(db, mirror);
  setChatLogMirror(db, mirror);
  registerOneLogReader(db, mirror);
  return mirror;
}

/** Name of the completion marker row in `one_log_migrations`. */
export const ONE_LOG_BACKFILL_MARKER = "one-log-step2a-backfill";

/** Outcome of {@link backfillOneLog}. */
export interface OneLogBackfillResult {
  readonly status: "backfilled" | "already-backfilled" | "skipped-empty" | "backup-failed";
  /** Sessions reconciled this run. */
  readonly sessions: number;
  /** `<db>.bak-<timestamp>` written before the first backfill. */
  readonly backup?: string;
  /** Sessions whose reconcile threw (marker withheld so the next start retries). */
  readonly failed?: number;
  readonly error?: string;
}

/**
 * One-time backfill of `session_entries` / `session_heads` from `cortex_chat_turns`. Idempotent:
 * reconcile only appends what is missing, and a completion marker makes every later call a single
 * indexed read. A consistent copy of the database (`VACUUM INTO`) is written to `<db>.bak-<timestamp>`
 * before the first backfill; an empty legacy table skips both the backup and the work.
 */
export function backfillOneLog(db: CortexDb, opts: { readonly dbPath: string; readonly now?: () => number }): OneLogBackfillResult {
  db.exec(`CREATE TABLE IF NOT EXISTS one_log_migrations (name TEXT PRIMARY KEY, completed_at INTEGER NOT NULL, detail TEXT)`);
  const done = (detail: string): void => {
    db.prepare(`INSERT OR REPLACE INTO one_log_migrations (name, completed_at, detail) VALUES (?, ?, ?)`).run(ONE_LOG_BACKFILL_MARKER, (opts.now ?? Date.now)(), detail);
  };
  if (db.prepare(`SELECT 1 AS x FROM one_log_migrations WHERE name = ?`).get(ONE_LOG_BACKFILL_MARKER) != null) return { status: "already-backfilled", sessions: 0 };
  const sessionIds = (db.prepare(`SELECT DISTINCT session_id FROM cortex_chat_turns ORDER BY session_id`).all() as Array<{ session_id: string }>).map((r) => r.session_id);
  if (sessionIds.length === 0) {
    done("skipped-empty");
    return { status: "skipped-empty", sessions: 0 };
  }
  let backup: string | undefined;
  if (opts.dbPath !== ":memory:" && opts.dbPath !== "") {
    const stamp = new Date((opts.now ?? Date.now)()).toISOString().replace(/[:.]/g, "-");
    backup = `${opts.dbPath}.bak-${stamp}`;
    try {
      db.prepare("VACUUM INTO ?").run(backup);
    } catch (e) {
      const error = e instanceof Object && "message" in e ? String(e.message) : String(e);
      cortexLog("warn", "one-log", "backfill skipped: backup failed", { error, backup });
      return { status: "backup-failed", sessions: 0, error };
    }
  }
  const mirror = oneLogMirrorFor(db);
  let failed = 0;
  for (const sid of sessionIds) {
    try {
      mirror.reconcile(sid);
    } catch (e) {
      failed += 1;
      cortexLog("warn", "one-log", "backfill: session reconcile failed", { sessionId: sid, error: e instanceof Object && "message" in e ? String(e.message) : String(e) });
    }
  }
  if (failed === 0) done(`sessions=${sessionIds.length}`);
  return { status: "backfilled", sessions: sessionIds.length, ...(backup !== undefined ? { backup } : {}), ...(failed > 0 ? { failed } : {}) };
}
