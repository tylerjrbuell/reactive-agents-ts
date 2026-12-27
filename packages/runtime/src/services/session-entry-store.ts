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
  /** Delete all entries and the snapshot for `sessionId`; returns deleted entry count. */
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
 * Create the `session_entries` and `session_snapshots` tables idempotently
 * inside the existing `runs.db` SQLite database.
 */
export function initSessionEntrySchema(db: DatabaseLike): void {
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

  const insertEntry = (entry: SessionEntry): void => {
    if (entry.kind === "compact_boundary" && hasEmbeddedHistoryBlob(entry)) {
      return;
    }
    const seq = nextSeq(entry.sessionId);
    const payloadJson = JSON.stringify(encodeEntry(entry));
    db.query(
      `INSERT OR REPLACE INTO session_entries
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
        const res = db
          .query(`DELETE FROM session_entries WHERE session_id = ?`)
          .run(sessionId);
        db.query(`DELETE FROM session_snapshots WHERE session_id = ?`).run(sessionId);
        return res.changes;
      }),
  };
}
