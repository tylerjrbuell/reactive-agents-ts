/**
 * session-entry-store.ts — C1 durable ChatSession DAG & sticky SessionSnapshot
 * persistence inside the existing `runs.db` SQLite database (zero second DB).
 *
 * Composed directly into {@link RunStore} (`run-store.ts`) alongside
 * `RunLedgerFactsStore` and `DurableWaitStore`. Every entry is validated
 * against `@reactive-agents/core`'s {@link SessionEntrySchema} (rejecting
 * embedded history blobs on `compact_boundary` entries).
 *
 * @module
 */
import { Effect, Either, Schema } from "effect";
import type { DatabaseLike } from "@reactive-agents/runtime-shim";
import {
  SessionEntrySchema,
  SessionSnapshotSchema,
  extractSessionEntryChain,
  generateSessionEntryId,
  hasEmbeddedHistoryBlob,
  type BranchHeadSessionEntry,
  type SessionEntry,
  type SessionSnapshot,
} from "@reactive-agents/core";

/**
 * Durable ChatSession DAG + sticky {@link SessionSnapshot} store interface,
 * composed into {@link RunStore} so chat sessions persist on the existing
 * `runs.db` / RunLedger with zero second database.
 */
export interface SessionEntryStore {
  /** Append a single validated {@link SessionEntry} to its session DAG. */
  readonly appendSessionEntry: (entry: SessionEntry) => Effect.Effect<void, never>;
  /** Fetch a single {@link SessionEntry} by `entryId`, or `undefined` if absent. */
  readonly getSessionEntry: (entryId: string) => Effect.Effect<SessionEntry | undefined, never>;
  /** List all persisted entries for `sessionId` in chronological insertion order (`seq ASC`). */
  readonly listSessionEntries: (sessionId: string) => Effect.Effect<readonly SessionEntry[], never>;
  /** Walk the `parentEntryId` lineage of `sessionId` up to `headEntryId` (or latest leaf). */
  readonly getSessionChain: (
    sessionId: string,
    headEntryId?: string,
  ) => Effect.Effect<readonly SessionEntry[], never>;
  /**
   * Fork a session's active lineage up to `fromEntryId` (or latest leaf) onto
   * `targetSessionId` with newly generated entry IDs and remapped parent links,
   * also copying the latest {@link SessionSnapshot} under `targetSessionId`.
   * Leaves `sourceSessionId` completely unmutated.
   */
  readonly forkSessionEntries: (
    sourceSessionId: string,
    targetSessionId: string,
    fromEntryId?: string,
  ) => Effect.Effect<readonly SessionEntry[], never>;
  /** Persist or replace the latest sticky {@link SessionSnapshot} for `snapshot.sessionId`. */
  readonly saveSessionSnapshot: (snapshot: SessionSnapshot) => Effect.Effect<void, never>;
  /** Load the latest persisted {@link SessionSnapshot} for `sessionId`, or `undefined` if absent. */
  readonly getLatestSessionSnapshot: (
    sessionId: string,
  ) => Effect.Effect<SessionSnapshot | undefined, never>;
  /**
   * Logically reset `sessionId` (the log is append-only): appends a
   * `branch_head` entry with `parentEntryId: null`, deletes the sticky snapshot,
   * and returns the number of active-chain entries before the reset. The raw
   * log (`listSessionEntries`) keeps every row; `getSessionChain` becomes empty.
   */
  readonly deleteSessionEntries: (sessionId: string) => Effect.Effect<number, never>;
}

interface PayloadRow {
  readonly payload_json: string;
}

interface SnapshotRow {
  readonly snapshot_json: string;
}

interface NextSeqRow {
  readonly next_seq: number;
}

interface SeqPayloadRow {
  readonly session_id: string;
  readonly seq: number;
  readonly payload_json: string;
}

interface HeadDbRow {
  readonly session_id: string;
  readonly head_entry_id: string | null;
  readonly last_seq: number;
  readonly turn_count: number;
  readonly unread_count: number;
  readonly last_read_seq: number;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly cost_usd: number;
  readonly cost_known: number;
  readonly updated_at: number;
}

/** One `session_heads` projection row: the derived sidebar summary of a session. */
export interface SessionHeadRow {
  readonly sessionId: string;
  /** Last entry of the ACTIVE chain (honoring `branch_head`), or `null` when the chain is empty. */
  readonly headEntryId: string | null;
  /** Highest log `seq` of the session. */
  readonly lastSeq: number;
  /** `turn` entries in the active chain. */
  readonly turnCount: number;
  /** Assistant turns in the active chain with `seq > lastReadSeq`. */
  readonly unreadCount: number;
  /** `lastReadSeq` of the latest `read_marker` (0 when none). */
  readonly lastReadSeq: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costUsd: number;
  /** `false` if any assistant turn in the active chain lacks `costKnown === true`. */
  readonly costKnown: boolean;
  /** Timestamp of the last appended entry. */
  readonly updatedAt: number;
}

interface SeqEntry {
  readonly seq: number;
  readonly entry: SessionEntry;
}

const decodeEntry = Schema.decodeUnknownEither(SessionEntrySchema);
const encodeEntry = Schema.encodeSync(SessionEntrySchema);
const decodeSnapshot = Schema.decodeUnknownEither(SessionSnapshotSchema);
const encodeSnapshot = Schema.encodeSync(SessionSnapshotSchema);

/** Safely parse and schema-decode a persisted `SessionEntry` JSON string. */
function parseStoredEntry(json: string): SessionEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    const decoded = decodeEntry(parsed);
    return Either.isRight(decoded) ? decoded.right : undefined;
  } catch {
    return undefined;
  }
}

/** Safely parse and schema-decode a persisted `SessionSnapshot` JSON string. */
function parseStoredSnapshot(json: string): SessionSnapshot | undefined {
  try {
    const parsed: unknown = JSON.parse(json);
    const decoded = decodeSnapshot(parsed);
    return Either.isRight(decoded) ? decoded.right : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pure lineage cloner shared by SQLite and in-memory {@link SessionEntryStore}
 * implementations. Re-mints `entryId`s and remaps `parentEntryId` (plus
 * `compactedUpToEntryId` and `session_snapshot.snapshot.sessionId`) so the
 * forked session is fully decoupled from `sourceChain`.
 */
export function cloneForkedChain(
  sourceChain: readonly SessionEntry[],
  targetSessionId: string,
): readonly SessionEntry[] {
  const idMap = new Map<string, string>();
  const cloned: SessionEntry[] = [];

  for (const entry of sourceChain) {
    const newId = generateSessionEntryId();
    idMap.set(entry.entryId, newId);
    const mappedParent =
      entry.parentEntryId === null ? null : (idMap.get(entry.parentEntryId) ?? null);

    if (entry.kind === "compact_boundary") {
      cloned.push({
        ...entry,
        entryId: newId,
        parentEntryId: mappedParent,
        sessionId: targetSessionId,
        compactedUpToEntryId:
          idMap.get(entry.compactedUpToEntryId) ?? entry.compactedUpToEntryId,
      });
    } else if (entry.kind === "session_snapshot") {
      cloned.push({
        ...entry,
        entryId: newId,
        parentEntryId: mappedParent,
        sessionId: targetSessionId,
        snapshot: {
          ...entry.snapshot,
          sessionId: targetSessionId,
        },
      });
    } else {
      cloned.push({
        ...entry,
        entryId: newId,
        parentEntryId: mappedParent,
        sessionId: targetSessionId,
      });
    }
  }

  return cloned;
}

/**
 * Pure projection of one session's log (in `seq` order) into its
 * {@link SessionHeadRow}. Shared by the live recompute path and
 * {@link rebuildSessionHeads} so both always agree.
 */
function computeHeadRow(sessionId: string, log: readonly SeqEntry[]): SessionHeadRow {
  const chain = extractSessionEntryChain(log.map((l) => l.entry));
  const seqById = new Map<string, number>();
  let lastReadSeq = 0;
  for (const { entry, seq } of log) {
    seqById.set(entry.entryId, seq);
    if (entry.kind === "read_marker") lastReadSeq = entry.lastReadSeq;
  }
  let turnCount = 0;
  let unreadCount = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let costKnown = true;
  for (const entry of chain) {
    if (entry.kind !== "turn") continue;
    turnCount += 1;
    tokensIn += entry.inputTokens ?? 0;
    tokensOut += entry.outputTokens ?? 0;
    costUsd += entry.costUsd ?? 0;
    if (entry.role === "assistant") {
      if (entry.costKnown !== true) costKnown = false;
      if ((seqById.get(entry.entryId) ?? 0) > lastReadSeq) unreadCount += 1;
    }
  }
  const last = log[log.length - 1];
  return {
    sessionId,
    headEntryId: chain.length > 0 ? chain[chain.length - 1]!.entryId : null,
    lastSeq: last?.seq ?? 0,
    turnCount,
    unreadCount,
    lastReadSeq,
    tokensIn,
    tokensOut,
    costUsd,
    costKnown,
    updatedAt: last?.entry.timestamp ?? 0,
  };
}

function writeHeadRow(db: DatabaseLike, row: SessionHeadRow): void {
  db.query(
    `INSERT OR REPLACE INTO session_heads
       (session_id, head_entry_id, last_seq, turn_count, unread_count, last_read_seq,
        tokens_in, tokens_out, cost_usd, cost_known, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.sessionId,
    row.headEntryId,
    row.lastSeq,
    row.turnCount,
    row.unreadCount,
    row.lastReadSeq,
    row.tokensIn,
    row.tokensOut,
    row.costUsd,
    row.costKnown ? 1 : 0,
    row.updatedAt,
  );
}

function toHeadRow(r: HeadDbRow): SessionHeadRow {
  return {
    sessionId: r.session_id,
    headEntryId: r.head_entry_id,
    lastSeq: r.last_seq,
    turnCount: r.turn_count,
    unreadCount: r.unread_count,
    lastReadSeq: r.last_read_seq,
    tokensIn: r.tokens_in,
    tokensOut: r.tokens_out,
    costUsd: r.cost_usd,
    costKnown: r.cost_known === 1,
    updatedAt: r.updated_at,
  };
}

/**
 * Recompute every `session_heads` row from `session_entries` (the log is the
 * source of truth; heads are a derived projection). Runs in one transaction and
 * returns the number of sessions rebuilt.
 */
export function rebuildSessionHeads(db: DatabaseLike): number {
  const run = db.transaction((): number => {
    db.exec(`DELETE FROM session_heads`);
    const rows = db
      .query(
        `SELECT session_id, seq, payload_json
           FROM session_entries
       ORDER BY session_id, seq`,
      )
      .all() as SeqPayloadRow[];
    let count = 0;
    let currentId: string | undefined;
    let log: SeqEntry[] = [];
    const flush = (): void => {
      if (currentId === undefined) return;
      writeHeadRow(db, computeHeadRow(currentId, log));
      count += 1;
    };
    for (const row of rows) {
      if (row.session_id !== currentId) {
        flush();
        currentId = row.session_id;
        log = [];
      }
      const entry = parseStoredEntry(row.payload_json);
      if (entry !== undefined) log.push({ seq: row.seq, entry });
    }
    flush();
    return count;
  });
  return run();
}

/**
 * Create the `session_entries`, `session_snapshots` and derived `session_heads`
 * tables idempotently inside the existing `runs.db` SQLite database, and make
 * `session_entries` append-only at the database level (BEFORE UPDATE / DELETE /
 * duplicate-INSERT triggers ABORT).
 */
export function initSessionEntrySchema(db: DatabaseLike): void {
  const headsExisted =
    db.query(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'session_heads'`).get() != null;
  db.exec(
    `CREATE TABLE IF NOT EXISTS session_entries (
      entry_id        TEXT PRIMARY KEY,
      session_id      TEXT NOT NULL,
      parent_entry_id TEXT,
      run_id          TEXT,
      kind            TEXT NOT NULL,
      timestamp       INTEGER NOT NULL,
      seq             INTEGER NOT NULL,
      payload_json    TEXT NOT NULL
    )`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_session_entries_session_seq
      ON session_entries (session_id, seq)`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS session_snapshots (
      session_id    TEXT PRIMARY KEY,
      snapshot_json TEXT NOT NULL,
      updated_at    INTEGER NOT NULL
    )`,
  );
  db.exec(
    `CREATE TABLE IF NOT EXISTS session_heads (
      session_id    TEXT PRIMARY KEY,
      head_entry_id TEXT,
      last_seq      INTEGER NOT NULL,
      turn_count    INTEGER NOT NULL,
      unread_count  INTEGER NOT NULL,
      last_read_seq INTEGER NOT NULL,
      tokens_in     INTEGER NOT NULL,
      tokens_out    INTEGER NOT NULL,
      cost_usd      REAL NOT NULL,
      cost_known    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    )`,
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_session_heads_updated
      ON session_heads (updated_at)`,
  );
  db.exec(
    `CREATE TRIGGER IF NOT EXISTS session_entries_no_update
     BEFORE UPDATE ON session_entries
     BEGIN SELECT RAISE(ABORT, 'session_entries is append-only: UPDATE is forbidden'); END`,
  );
  db.exec(
    `CREATE TRIGGER IF NOT EXISTS session_entries_no_delete
     BEFORE DELETE ON session_entries
     BEGIN SELECT RAISE(ABORT, 'session_entries is append-only: DELETE is forbidden'); END`,
  );
  // INSERT OR REPLACE resolves a PK conflict by deleting the old row WITHOUT
  // firing DELETE triggers (recursive_triggers is off), so guard duplicates here.
  db.exec(
    `CREATE TRIGGER IF NOT EXISTS session_entries_no_replace
     BEFORE INSERT ON session_entries
     WHEN EXISTS (SELECT 1 FROM session_entries WHERE entry_id = NEW.entry_id)
     BEGIN SELECT RAISE(ABORT, 'session_entries is append-only: REPLACE is forbidden'); END`,
  );
  const hasEntries = db.query(`SELECT 1 AS x FROM session_entries LIMIT 1`).get() != null;
  if (!headsExisted && hasEntries) rebuildSessionHeads(db);
}

/**
 * Build the SQLite-backed {@link SessionEntryStore} operations over an open
 * `runs.db` {@link DatabaseLike} handle.
 */
export function makeSessionEntryStore(db: DatabaseLike): SessionEntryStore {
  const nextSeq = (sessionId: string): number => {
    const row = db
      .query(
        `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
           FROM session_entries
          WHERE session_id = ?`,
      )
      .get(sessionId) as NextSeqRow | undefined;
    return row?.next_seq ?? 1;
  };

  const loadLog = (sessionId: string): SeqEntry[] => {
    const rows = db
      .query(
        `SELECT session_id, seq, payload_json
           FROM session_entries
          WHERE session_id = ?
       ORDER BY seq ASC`,
      )
      .all(sessionId) as SeqPayloadRow[];
    const log: SeqEntry[] = [];
    for (const row of rows) {
      const entry = parseStoredEntry(row.payload_json);
      if (entry !== undefined) log.push({ seq: row.seq, entry });
    }
    return log;
  };

  const readHeadRow = (sessionId: string): SessionHeadRow | undefined => {
    const row = db
      .query(`SELECT * FROM session_heads WHERE session_id = ?`)
      .get(sessionId) as HeadDbRow | null | undefined;
    return row != null ? toHeadRow(row) : undefined;
  };

  const recomputeHead = (sessionId: string): void => {
    writeHeadRow(db, computeHeadRow(sessionId, loadLog(sessionId)));
  };

  /**
   * Maintain `session_heads` after appending `entry` at `seq`. A turn that
   * directly extends the current head (and is not older than it) is applied
   * incrementally; every other kind recomputes that session's row.
   */
  const updateHead = (entry: SessionEntry, seq: number): void => {
    const prev = readHeadRow(entry.sessionId);
    if (prev !== undefined && entry.kind === "turn" && entry.parentEntryId === prev.headEntryId) {
      const headTs =
        prev.headEntryId === null
          ? undefined
          : (
              db
                .query(`SELECT timestamp FROM session_entries WHERE entry_id = ?`)
                .get(prev.headEntryId) as { timestamp: number } | null | undefined
            )?.timestamp;
      if (prev.headEntryId === null || (headTs !== undefined && entry.timestamp >= headTs)) {
        const assistant = entry.role === "assistant";
        writeHeadRow(db, {
          ...prev,
          headEntryId: entry.entryId,
          lastSeq: seq,
          turnCount: prev.turnCount + 1,
          unreadCount: prev.unreadCount + (assistant && seq > prev.lastReadSeq ? 1 : 0),
          tokensIn: prev.tokensIn + (entry.inputTokens ?? 0),
          tokensOut: prev.tokensOut + (entry.outputTokens ?? 0),
          costUsd: prev.costUsd + (entry.costUsd ?? 0),
          costKnown: prev.costKnown && (!assistant || entry.costKnown === true),
          updatedAt: entry.timestamp,
        });
        return;
      }
    }
    recomputeHead(entry.sessionId);
  };

  const insertEntry = (entry: SessionEntry): void => {
    if (entry.kind === "compact_boundary" && hasEmbeddedHistoryBlob(entry)) {
      return;
    }
    const exists = db
      .query(`SELECT 1 AS x FROM session_entries WHERE entry_id = ?`)
      .get(entry.entryId);
    if (exists != null) return; // append-only: first write of an entryId wins
    const payloadJson = JSON.stringify(encodeEntry(entry));
    const tx = db.transaction((): void => {
      const seq = nextSeq(entry.sessionId);
      db.query(
        `INSERT INTO session_entries
           (entry_id, session_id, parent_entry_id, run_id, kind, timestamp, seq, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.entryId,
        entry.sessionId,
        entry.parentEntryId,
        entry.runId ?? null,
        entry.kind,
        entry.timestamp,
        seq,
        payloadJson,
      );
      updateHead(entry, seq);
    });
    tx();
  };

  const listEntriesSync = (sessionId: string): readonly SessionEntry[] => {
    const rows = db
      .query(
        `SELECT payload_json
           FROM session_entries
          WHERE session_id = ?
       ORDER BY seq ASC`,
      )
      .all(sessionId) as PayloadRow[];
    const entries: SessionEntry[] = [];
    for (const row of rows) {
      const parsed = parseStoredEntry(row.payload_json);
      if (parsed !== undefined) entries.push(parsed);
    }
    return entries;
  };

  const getLatestSnapshotSync = (sessionId: string): SessionSnapshot | undefined => {
    const row = db
      .query(
        `SELECT snapshot_json
           FROM session_snapshots
          WHERE session_id = ?`,
      )
      .get(sessionId) as SnapshotRow | null | undefined;
    return row != null ? parseStoredSnapshot(row.snapshot_json) : undefined;
  };

  const saveSnapshotSync = (snapshot: SessionSnapshot): void => {
    const snapshotJson = JSON.stringify(encodeSnapshot(snapshot));
    db.query(
      `INSERT OR REPLACE INTO session_snapshots
         (session_id, snapshot_json, updated_at)
       VALUES (?, ?, ?)`,
    ).run(snapshot.sessionId, snapshotJson, snapshot.updatedAt);
  };

  return {
    appendSessionEntry: (entry) =>
      Effect.sync(() => {
        insertEntry(entry);
      }),

    getSessionEntry: (entryId) =>
      Effect.sync(() => {
        const row = db
          .query(
            `SELECT payload_json
               FROM session_entries
              WHERE entry_id = ?`,
          )
          .get(entryId) as PayloadRow | null | undefined;
        return row != null ? parseStoredEntry(row.payload_json) : undefined;
      }),

    listSessionEntries: (sessionId) => Effect.sync(() => listEntriesSync(sessionId)),

    getSessionChain: (sessionId, headEntryId) =>
      Effect.sync(() => extractSessionEntryChain(listEntriesSync(sessionId), headEntryId)),

    forkSessionEntries: (sourceSessionId, targetSessionId, fromEntryId) =>
      Effect.sync(() => {
        const sourceChain = extractSessionEntryChain(
          listEntriesSync(sourceSessionId),
          fromEntryId,
        );
        const cloned = cloneForkedChain(sourceChain, targetSessionId);
        for (const entry of cloned) {
          insertEntry(entry);
        }
        const sourceSnapshot = getLatestSnapshotSync(sourceSessionId);
        if (sourceSnapshot !== undefined) {
          saveSnapshotSync({
            ...sourceSnapshot,
            sessionId: targetSessionId,
          });
        }
        return cloned;
      }),

    saveSessionSnapshot: (snapshot) =>
      Effect.sync(() => {
        saveSnapshotSync(snapshot);
      }),

    getLatestSessionSnapshot: (sessionId) =>
      Effect.sync(() => getLatestSnapshotSync(sessionId)),

    deleteSessionEntries: (sessionId) =>
      Effect.sync(() => {
        const log = listEntriesSync(sessionId);
        if (log.length === 0) {
          db.query(`DELETE FROM session_snapshots WHERE session_id = ?`).run(sessionId);
          return 0;
        }
        const activeCount = extractSessionEntryChain(log).length;
        const reset: BranchHeadSessionEntry = {
          entryId: generateSessionEntryId(),
          parentEntryId: null,
          sessionId,
          timestamp: Date.now(),
          kind: "branch_head",
        };
        insertEntry(reset);
        db.query(`DELETE FROM session_snapshots WHERE session_id = ?`).run(sessionId);
        return activeCount;
      }),
  };
}
