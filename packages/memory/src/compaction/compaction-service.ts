import { Effect, Context, Layer } from "effect";
import type { CompactionConfig } from "../types.js";
import { CompactionError, DatabaseError } from "../errors.js";
import { MemoryDatabase } from "../database.js";

// ─── Service Tag ───

export class CompactionService extends Context.Tag("CompactionService")<
  CompactionService,
  {
    /** Run compaction for an agent using the given strategy. */
    readonly compact: (
      agentId: string,
      config: CompactionConfig,
    ) => Effect.Effect<number, CompactionError | DatabaseError>;

    /** Count-based compaction: remove lowest-importance entries above threshold. */
    readonly compactByCount: (
      agentId: string,
      maxEntries: number,
    ) => Effect.Effect<number, DatabaseError>;

    /** Time-based compaction: remove entries older than interval. */
    readonly compactByTime: (
      agentId: string,
      intervalMs: number,
    ) => Effect.Effect<number, DatabaseError>;

    /** Semantic compaction: merge near-duplicate entries (by FTS5 similarity). */
    readonly compactBySimilarity: (
      agentId: string,
      threshold: number,
    ) => Effect.Effect<number, DatabaseError>;

    /** Progressive compaction: count -> time -> decay. */
    readonly compactProgressive: (
      agentId: string,
      config: CompactionConfig,
    ) => Effect.Effect<number, DatabaseError>;

    /** Prune episodic_log entries older than ttlDays, preserving strategy-outcome and reflexion-critique rows. */
    readonly pruneEpisodicLog: (
      agentId: string,
      ttlDays: number,
    ) => Effect.Effect<number, DatabaseError>;
  }
>() {}

// ─── Live Implementation ───

export const CompactionServiceLive = Layer.effect(
  CompactionService,
  Effect.gen(function* () {
    const db = yield* MemoryDatabase;

    const compactByCount = (agentId: string, maxEntries: number) =>
      Effect.gen(function* () {
        const countRows = yield* db.query<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM semantic_memory WHERE agent_id = ?`,
          [agentId],
        );
        const count = countRows[0]?.cnt ?? 0;
        if (count <= maxEntries) return 0;

        return yield* db.exec(
          `DELETE FROM semantic_memory WHERE id IN (
            SELECT id FROM semantic_memory
            WHERE agent_id = ?
            ORDER BY importance ASC, last_accessed_at ASC
            LIMIT ?
          )`,
          [agentId, count - maxEntries],
        );
      });

    const compactByTime = (agentId: string, intervalMs: number) =>
      db.exec(
        `DELETE FROM semantic_memory
         WHERE agent_id = ? AND updated_at < ? AND importance < 0.5`,
        [agentId, new Date(Date.now() - intervalMs).toISOString()],
      );

    // Exact-content deduplication keeping the highest-importance row per content group.
    const compactBySimilarity = (agentId: string, _threshold: number) =>
      db.exec(
        `DELETE FROM semantic_memory
         WHERE agent_id = ?
           AND id NOT IN (
             SELECT id FROM (
               SELECT id,
                      ROW_NUMBER() OVER (
                        PARTITION BY content
                        ORDER BY importance DESC, id ASC
                      ) AS rn
               FROM semantic_memory
               WHERE agent_id = ?
             )
             WHERE rn = 1
           )`,
        [agentId, agentId],
      );

    const compactProgressive = (agentId: string, config: CompactionConfig) =>
      Effect.gen(function* () {
        let totalRemoved = 0;

        totalRemoved += yield* compactByCount(
          agentId,
          config.maxEntries ?? 1000,
        );
        totalRemoved += yield* compactByTime(
          agentId,
          config.intervalMs ?? 86_400_000,
        );

        const decayFactor = config.decayFactor ?? 0.05;
        yield* db.exec(
          `UPDATE semantic_memory
           SET importance = MAX(0, importance - ?)
           WHERE agent_id = ? AND access_count < 3 AND importance > 0.1`,
          [decayFactor, agentId],
        );

        return totalRemoved;
      });

    return {
      compact: (agentId, config) => {
        switch (config.strategy) {
          case "count":
            return compactByCount(agentId, config.maxEntries ?? 1000);
          case "time":
            return compactByTime(agentId, config.intervalMs ?? 86_400_000);
          case "semantic":
            return compactBySimilarity(
              agentId,
              config.similarityThreshold ?? 0.92,
            );
          case "progressive":
            return compactProgressive(agentId, config);
        }
      },

      compactByCount,
      compactByTime,
      compactBySimilarity,
      compactProgressive,

      pruneEpisodicLog: (agentId, ttlDays) =>
        Effect.gen(function* () {
          const cutoff = new Date(Date.now() - ttlDays * 86_400_000).toISOString();
          const before = yield* db.query<{ cnt: number }>(
            `SELECT COUNT(*) as cnt FROM episodic_log
             WHERE agent_id = ?
               AND created_at < ?
               AND event_type NOT IN ('strategy-outcome', 'reflexion-critique')`,
            [agentId, cutoff],
          );
          const toDelete = before[0]?.cnt ?? 0;
          if (toDelete === 0) return 0;
          yield* db.exec(
            `DELETE FROM episodic_log
             WHERE agent_id = ?
               AND created_at < ?
               AND event_type NOT IN ('strategy-outcome', 'reflexion-critique')`,
            [agentId, cutoff],
          );
          return toDelete;
        }),
    };
  }),
);
