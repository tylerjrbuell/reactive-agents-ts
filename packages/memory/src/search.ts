import { Effect, Context, Layer } from "effect";
import { MemoryDatabase } from "./database.js";
import type { SearchOptions, SemanticEntry, DailyLogEntry } from "./types.js";
import type { MemoryId } from "./types.js";
import { DatabaseError } from "./errors.js";
import { safeJsonParse } from "./json-utils.js";
import { toFts5Query } from "./fts5-query.js";
import { rowToSemanticEntry, searchSemanticRows } from "./services/semantic-rows.js";
import { escapeLike } from "./path-safety.js";
import { filterSemanticForRecall } from "./self-capability-claim.js";
import { filterToolGateRefusals, scrubEpisodesToolGateRefusals } from "./tool-gate-error.js";

/**
 * Default maximum number of embedded `semantic_memory` rows scanned by the
 * bounded pure-JS cosine fallback when `sqlite-vec` (`vec0`) is unavailable.
 */
export const MAX_VECTOR_SCAN_ROWS = 2_000;

/** Active backend used to execute a vector similarity search. */
export type VectorSearchBackend = "sqlite-vec" | "js-cosine";

/** Options controlling vector similarity search execution. */
export interface VectorSearchOptions {
  /**
   * Maximum number of rows scanned in the pure-JS cosine fallback.
   * Rows are selected by `importance DESC, last_accessed_at DESC`.
   * Defaults to {@link MAX_VECTOR_SCAN_ROWS}.
   */
  readonly maxScanRows?: number;
}

/** Explicit runtime telemetry describing how a vector search ran. */
export interface VectorSearchMeta {
  /** Backend executed for this query (`"sqlite-vec"` or `"js-cosine"`). */
  readonly backend: VectorSearchBackend;
  /** Number of candidate rows scanned before ranking and recall filtering. */
  readonly scannedRows: number;
  /** True when the pure-JS cosine fallback hit `maxScanRows` and capped the scan. */
  readonly truncated: boolean;
}

/** Vector search entries paired with backend execution telemetry. */
export interface VectorSearchResult {
  readonly entries: SemanticEntry[];
  readonly meta: VectorSearchMeta;
}

type SemanticMemoryRow = {
  id: string;
  agent_id: string;
  content: string;
  summary: string;
  importance: number;
  verified: number;
  tags: string;
  embedding: ArrayBuffer | null;
  created_at: string;
  updated_at: string;
  access_count: number;
  last_accessed_at: string;
};

// ─── Service Tag ───

export class MemorySearchService extends Context.Tag("MemorySearchService")<
  MemorySearchService,
  {
    /** Full-text search across semantic memory (FTS5). Tier 1 + 2. */
    readonly searchSemantic: (
      options: SearchOptions,
    ) => Effect.Effect<SemanticEntry[], DatabaseError>;

    /** Full-text search across episodic log (FTS5). Tier 1 + 2. */
    readonly searchEpisodic: (
      options: SearchOptions,
    ) => Effect.Effect<DailyLogEntry[], DatabaseError>;

    /**
     * Vector similarity search across semantic memory.
     *
     * Dual-mode runtime behavior:
     * - When `MemoryDatabase.hasVec0` is `true` and a `semantic_vec` virtual table
     *   exists, runs indexed `sqlite-vec` KNN (`backend: "sqlite-vec"`).
     * - Otherwise (default slim installs without `sqlite-vec`), runs a bounded
     *   pure-JS cosine similarity scan over `semantic_memory` ordered by
     *   `importance DESC, last_accessed_at DESC` capped at `options.maxScanRows`
     *   (default {@link MAX_VECTOR_SCAN_ROWS}), logging a warning when truncated.
     *
     * Recall-safety filters (`filterSemanticForRecall` and `filterToolGateRefusals`)
     * are applied before taking the top `limit` entries. Does not fail when `vec0`
     * is absent.
     */
    readonly searchVector: (
      queryEmbedding: readonly number[],
      agentId: string,
      limit: number,
      options?: VectorSearchOptions,
    ) => Effect.Effect<SemanticEntry[], DatabaseError>;

    /**
     * Same dual-mode behavior as {@link searchVector}, returning explicit backend
     * telemetry (`backend`, `scannedRows`, `truncated`) alongside the entries.
     */
    readonly searchVectorDetailed: (
      queryEmbedding: readonly number[],
      agentId: string,
      limit: number,
      options?: VectorSearchOptions,
    ) => Effect.Effect<VectorSearchResult, DatabaseError>;
  }
>() {}

// ─── Live Implementation ───

/**
 * Build the search layer. `selfNames` (the agent's own names) widen the
 * recall filter for claims about the agent's own tools/access to
 * third-person claims ("Jarvis has no file access").
 */
export const makeMemorySearchServiceLive = (selfNames?: readonly string[]) => Layer.effect(
  MemorySearchService,
  Effect.gen(function* () {
    const db = yield* MemoryDatabase;

    const searchVectorDetailed = (
      queryEmbedding: readonly number[],
      agentId: string,
      limit: number,
      options?: VectorSearchOptions,
    ): Effect.Effect<VectorSearchResult, DatabaseError> =>
      Effect.gen(function* () {
        if (db.hasVec0) {
          const tableRows = yield* db.query<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'semantic_vec'`,
          );
          if (tableRows.length > 0) {
            const queryBuf = Buffer.from(new Float32Array(queryEmbedding).buffer);
            const rows = yield* db.query<SemanticMemoryRow>(
              `SELECT sm.*
               FROM semantic_vec sv
               JOIN semantic_memory sm ON sm.rowid = sv.rowid
               WHERE sv.embedding MATCH ?
                 AND sm.agent_id = ?
               ORDER BY sv.distance
               LIMIT ?`,
              [queryBuf, agentId, limit],
            );
            const withoutClaims = filterSemanticForRecall(
              rows.map(rowToSemanticEntry),
              selfNames,
            ).kept;
            const entries = filterToolGateRefusals(withoutClaims).kept.slice(0, limit);
            return {
              entries,
              meta: {
                backend: "sqlite-vec",
                scannedRows: rows.length,
                truncated: false,
              },
            };
          }
        }

        const maxScanRows = Math.max(
          0,
          Math.floor(options?.maxScanRows ?? MAX_VECTOR_SCAN_ROWS),
        );
        if (maxScanRows === 0) {
          return {
            entries: [],
            meta: {
              backend: "js-cosine",
              scannedRows: 0,
              truncated: false,
            },
          };
        }

        // Bounded pure-JS cosine fallback: fetch cap + 1 to detect truncation
        // without issuing a separate COUNT(*) query.
        const rawRows = yield* db.query<SemanticMemoryRow>(
          `SELECT * FROM semantic_memory
           WHERE agent_id = ? AND embedding IS NOT NULL
           ORDER BY importance DESC, last_accessed_at DESC
           LIMIT ?`,
          [agentId, maxScanRows + 1],
        );

        const truncated = rawRows.length > maxScanRows;
        const rows = truncated ? rawRows.slice(0, maxScanRows) : rawRows;

        if (truncated) {
          yield* Effect.logWarning(
            `[memory] searchVector js-cosine scan truncated at ${maxScanRows} rows for agent "${agentId}" (ordered by importance DESC, last_accessed_at DESC). Install sqlite-vec for unbounded KNN.`,
          );
        }

        if (rows.length === 0) {
          return {
            entries: [],
            meta: {
              backend: "js-cosine",
              scannedRows: 0,
              truncated: false,
            },
          };
        }

        const scored = rows
          .map((r) => {
            if (!r.embedding) return null;
            const buf = r.embedding instanceof ArrayBuffer
              ? r.embedding
              : (r.embedding as unknown as Uint8Array).buffer;
            const stored = Array.from(new Float32Array(buf));
            const sim = cosineSimilarity(queryEmbedding, stored);
            return { row: r, similarity: sim };
          })
          .filter(
            (x): x is { row: SemanticMemoryRow; similarity: number } =>
              x !== null,
          );

        // Sort by similarity descending. Recall boundary: drop claims about
        // the agent's own tools/access (the same filter as searchSemantic,
        // see self-capability-claim.ts) and blocked empty-arg tool-gate
        // refusals (see tool-gate-error.ts) before taking the top N, so a
        // dropped entry does not cost a result slot.
        scored.sort((a, b) => b.similarity - a.similarity);
        const ranked = scored.map(({ row }) => rowToSemanticEntry(row));
        const withoutClaims = filterSemanticForRecall(ranked, selfNames).kept;
        const entries = filterToolGateRefusals(withoutClaims).kept.slice(0, limit);

        return {
          entries,
          meta: {
            backend: "js-cosine",
            scannedRows: rows.length,
            truncated,
          },
        };
      });

    return {
      searchSemantic: (options) => searchSemanticRows(db, options, selfNames),

      searchEpisodic: (options) =>
        Effect.gen(function* () {
          const limit = options.limit ?? 20;
          const ftsQuery = toFts5Query(options.query);
          if (db.hasFTS5 && ftsQuery.length === 0) return [];
          const rows = yield* db.query<{
            id: string;
            agent_id: string;
            date: string;
            content: string;
            task_id: string | null;
            event_type: string;
            cost: number | null;
            duration: number | null;
            metadata: string;
            created_at: string;
          }>(
            db.hasFTS5
              ? `SELECT el.*
                 FROM episodic_log el
                 JOIN episodic_fts ON episodic_fts.id = el.id
                 WHERE episodic_fts MATCH ?
                   AND el.agent_id = ?
                 ORDER BY rank
                 LIMIT ?`
              : `SELECT *
                 FROM episodic_log
                 WHERE content LIKE ? ESCAPE '\\'
                   AND agent_id = ?
                 ORDER BY created_at DESC
                 LIMIT ?`,
            db.hasFTS5
              ? [ftsQuery, options.agentId, limit]
              : [`%${escapeLike(options.query)}%`, options.agentId, limit],
          );

          const episodes = rows.map((r) => ({
            id: r.id as MemoryId,
            agentId: r.agent_id,
            date: r.date,
            content: r.content,
            taskId: r.task_id ?? undefined,
            eventType: r.event_type as DailyLogEntry["eventType"],
            cost: r.cost ?? undefined,
            duration: r.duration ?? undefined,
            metadata: safeJsonParse<Record<string, unknown>>(r.metadata, {}),
            createdAt: new Date(r.created_at),
          })) satisfies DailyLogEntry[];
          return scrubEpisodesToolGateRefusals(episodes).kept;
        }),

      searchVector: (queryEmbedding, agentId, limit, options) =>
        searchVectorDetailed(queryEmbedding, agentId, limit, options).pipe(
          Effect.map((result) => result.entries),
        ),

      searchVectorDetailed,
    };
  }),
);

/** The search layer with no agent names (first-person and "the assistant" claims only). */
export const MemorySearchServiceLive = makeMemorySearchServiceLive();

/** Cosine similarity between two vectors. Returns 0 if either has zero magnitude. */
function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i]! * b[i]!;
    magA += a[i]! * a[i]!;
    magB += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}
