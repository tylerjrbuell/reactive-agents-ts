import { Effect, Context, Layer } from "effect";
import type { SemanticEntry, MemoryId, MemoryProvenance, SearchOptions } from "../types.js";
import { provenanceClause } from "../provenance-filter.js";
import { MemoryNotFoundError, DatabaseError } from "../errors.js";
import { MemoryDatabase } from "../database.js";
import { safeJsonParse } from "../json-utils.js";
import { containsSelfCapabilityClaim } from "../self-capability-claim.js";
import { containsToolGateRefusal } from "../tool-gate-error.js";
import { rowToSemanticEntry, searchSemanticRows } from "./semantic-rows.js";

// ─── Service Tag ───

export class SemanticMemoryService extends Context.Tag("SemanticMemoryService")<
  SemanticMemoryService,
  {
    /** Store a semantic memory entry. */
    readonly store: (
      entry: SemanticEntry,
    ) => Effect.Effect<MemoryId, DatabaseError>;

    /** Get entry by ID. */
    readonly get: (
      id: MemoryId,
    ) => Effect.Effect<SemanticEntry, MemoryNotFoundError | DatabaseError>;

    /** Update an existing entry. */
    readonly update: (
      id: MemoryId,
      patch: Partial<
        Pick<
          SemanticEntry,
          "content" | "summary" | "importance" | "verified" | "pinned" | "tags"
        >
      >,
    ) => Effect.Effect<void, DatabaseError>;

    /** Delete an entry. */
    readonly delete: (id: MemoryId) => Effect.Effect<void, DatabaseError>;

    /** Set or clear the pinned flag on a semantic entry. */
    readonly setPinned: (
      id: MemoryId,
      pinned: boolean,
    ) => Effect.Effect<void, DatabaseError>;

    /**
     * List pinned core entries for an agent, ordered by importance DESC,
     * updated_at DESC.
     */
    readonly listPinned: (
      agentId: string,
      maxEntries?: number,
    ) => Effect.Effect<SemanticEntry[], DatabaseError>;

    /**
     * Get all entries for an agent, sorted by importance desc. `filter`
     * narrows to entries a given task and/or run wrote (provenance).
     */
    readonly listByAgent: (
      agentId: string,
      limit?: number,
      filter?: MemoryProvenance,
    ) => Effect.Effect<SemanticEntry[], DatabaseError>;

    /**
     * Text search over an agent's entries (FTS5 ranked; LIKE fallback on
     * Node sqlite). Results carry provenance (`taskId` / `runId`) when the
     * writer recorded it; `options.taskId` / `options.runId` filter by it.
     */
    readonly search: (
      options: SearchOptions,
    ) => Effect.Effect<SemanticEntry[], DatabaseError>;

    /** Increment access count and update last_accessed_at. */
    readonly recordAccess: (id: MemoryId) => Effect.Effect<void, DatabaseError>;

    /** Generate memory.md projection (top N entries by importance, max 200 lines). */
    readonly generateMarkdown: (
      agentId: string,
      maxLines?: number,
    ) => Effect.Effect<string, DatabaseError>;
  }
>() {}

// ─── Live Implementation ───

/**
 * Build the semantic memory layer. `selfNames` (the agent's own names) widen
 * the recall filter for claims about the agent's own tools/access (search and
 * the memory.md projection) to third-person claims ("Jarvis has no file access").
 */
export const makeSemanticMemoryServiceLive = (selfNames?: readonly string[]) => Layer.effect(
  SemanticMemoryService,
  Effect.gen(function* () {
    const db = yield* MemoryDatabase;

    return {
      store: (entry) =>
        Effect.gen(function* () {
          const embBlob =
            entry.embedding && entry.embedding.length > 0
              ? Buffer.from(new Float32Array(entry.embedding).buffer)
              : null;
          yield* db.exec(
            `INSERT OR REPLACE INTO semantic_memory
             (id, agent_id, content, summary, importance, verified, pinned, tags, embedding, created_at, updated_at, access_count, last_accessed_at, task_id, run_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              entry.id,
              entry.agentId,
              entry.content,
              entry.summary,
              entry.importance,
              entry.verified ? 1 : 0,
              entry.pinned ? 1 : 0,
              JSON.stringify(entry.tags),
              embBlob,
              entry.createdAt.toISOString(),
              entry.updatedAt.toISOString(),
              entry.accessCount,
              entry.lastAccessedAt.toISOString(),
              entry.taskId ?? null,
              entry.runId ?? null,
            ],
          );
          return entry.id;
        }),

      get: (id) =>
        Effect.gen(function* () {
          const rows = yield* db.query(
            `SELECT * FROM semantic_memory WHERE id = ?`,
            [id],
          );
          if (rows.length === 0) {
            return yield* Effect.fail(
              new MemoryNotFoundError({
                memoryId: id,
                message: `Semantic entry ${id} not found`,
              }),
            );
          }
          return rowToSemanticEntry(rows[0]!);
        }),

      update: (id, patch) =>
        Effect.gen(function* () {
          const sets: string[] = [];
          const params: unknown[] = [];

          if (patch.content !== undefined) {
            sets.push("content = ?");
            params.push(patch.content);
          }
          if (patch.summary !== undefined) {
            sets.push("summary = ?");
            params.push(patch.summary);
          }
          if (patch.importance !== undefined) {
            sets.push("importance = ?");
            params.push(patch.importance);
          }
          if (patch.verified !== undefined) {
            sets.push("verified = ?");
            params.push(patch.verified ? 1 : 0);
          }
          if (patch.pinned !== undefined) {
            sets.push("pinned = ?");
            params.push(patch.pinned ? 1 : 0);
          }
          if (patch.tags !== undefined) {
            sets.push("tags = ?");
            params.push(JSON.stringify(patch.tags));
          }

          sets.push("updated_at = ?");
          params.push(new Date().toISOString());
          params.push(id);

          yield* db.exec(
            `UPDATE semantic_memory SET ${sets.join(", ")} WHERE id = ?`,
            params,
          );
        }),

      delete: (id) =>
        db
          .exec(`DELETE FROM semantic_memory WHERE id = ?`, [id])
          .pipe(Effect.asVoid),

      setPinned: (id, pinned) =>
        db
          .exec(`UPDATE semantic_memory SET pinned = ? WHERE id = ?`, [
            pinned ? 1 : 0,
            id,
          ])
          .pipe(Effect.asVoid),

      listPinned: (agentId, maxEntries = 30) =>
        db
          .query(
            `SELECT * FROM semantic_memory WHERE agent_id = ? AND pinned = 1 ORDER BY importance DESC, updated_at DESC LIMIT ?`,
            [agentId, maxEntries],
          )
          .pipe(Effect.map((rows) => rows.map(rowToSemanticEntry))),

      listByAgent: (agentId, limit = 100, filter) => {
        const prov = provenanceClause(filter);
        return db
          .query(
            `SELECT * FROM semantic_memory WHERE agent_id = ? ${prov.sql} ORDER BY importance DESC, updated_at DESC LIMIT ?`,
            [agentId, ...prov.params, limit],
          )
          .pipe(Effect.map((rows) => rows.map(rowToSemanticEntry)));
      },

      search: (options) => searchSemanticRows(db, options, selfNames),

      recordAccess: (id) =>
        db
          .exec(
            `UPDATE semantic_memory SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`,
            [new Date().toISOString(), id],
          )
          .pipe(Effect.asVoid),

      generateMarkdown: (agentId, maxLines = 200) =>
        Effect.gen(function* () {
          const entries = yield* db.query<{
            content: string;
            summary: string;
            importance: number;
            tags: string;
            updated_at: string;
          }>(
            `SELECT content, summary, importance, tags, updated_at
             FROM semantic_memory
             WHERE agent_id = ?
             ORDER BY importance DESC, updated_at DESC
             LIMIT 50`,
            [agentId],
          );

          return formatSemanticMarkdown(
            agentId,
            entries.map((entry) => ({
              content: entry.content,
              summary: entry.summary,
              importance: entry.importance,
              tags: safeJsonParse<string[]>(entry.tags, []),
            })),
            maxLines,
            selfNames,
          );
        }),
    };
  }),
);

/**
 * Format semantic memory entries into deterministic markdown (no dynamic
 * timestamps) so unchanged memory produces byte-identical prompt prefixes.
 */
export const formatSemanticMarkdown = (
  agentId: string,
  entries: ReadonlyArray<Pick<SemanticEntry, "content" | "summary" | "importance" | "tags">>,
  maxLines = 200,
  selfNames?: readonly string[],
): string => {
  if (entries.length === 0) return "";

  // Recall boundary: claims about the agent's own tools/access and
  // blocked empty-arg tool-gate refusals are never projected.
  const recallable = entries.filter(
    (e) =>
      !containsSelfCapabilityClaim(e.content, selfNames, e.tags) &&
      !containsToolGateRefusal(e.content),
  );
  if (recallable.length === 0) return "";

  const lines: string[] = [
    `# Agent Memory — ${agentId}`,
    "",
  ];

  for (const entry of recallable) {
    const tagStr = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
    const importanceBar = "\u2588".repeat(Math.round(entry.importance * 5));
    lines.push(`## ${importanceBar} (${entry.importance.toFixed(2)})${tagStr}`);
    lines.push(entry.summary);
    lines.push("");

    if (lines.length >= maxLines) break;
  }

  return lines.slice(0, maxLines).join("\n");
};

/** The semantic memory layer with no agent names (first-person and "the assistant" claims only). */
export const SemanticMemoryServiceLive = makeSemanticMemoryServiceLive();
