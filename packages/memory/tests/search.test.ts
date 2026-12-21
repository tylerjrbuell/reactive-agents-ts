import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Layer } from "effect";
import {
  MemorySearchService,
  MemorySearchServiceLive,
  makeMemorySearchServiceLive,
  MemoryDatabaseLive,
  MemoryDatabase,
  MAX_VECTOR_SCAN_ROWS,
} from "../src/index.js";
import type { MemoryId } from "../src/types.js";
import { defaultMemoryConfig } from "../src/types.js";
import * as fs from "node:fs";
import * as path from "node:path";

const TEST_DB_DIR = "/tmp/test-search-db";
const TEST_DB = path.join(TEST_DB_DIR, "search.db");

describe("MemorySearchService", () => {
  afterEach(() => {
    try {
      fs.unlinkSync(TEST_DB);
      fs.unlinkSync(TEST_DB + "-wal");
      fs.unlinkSync(TEST_DB + "-shm");
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(TEST_DB_DIR, { recursive: true });
    } catch {
      /* ignore */
    }
  });

  const config = { ...defaultMemoryConfig("test-agent"), dbPath: TEST_DB };
  const dbLayer = MemoryDatabaseLive(config);
  const serviceLayer = MemorySearchServiceLive.pipe(Layer.provide(dbLayer));
  const fullLayer = Layer.mergeAll(serviceLayer, dbLayer);

  const run = <A, E>(
    effect: Effect.Effect<A, E, MemorySearchService | MemoryDatabase>,
  ) =>
    Effect.runPromise(
      Effect.scoped(effect.pipe(Effect.provide(fullLayer))),
    );

  it("should search semantic memory via FTS5", async () => {
    const results = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const search = yield* MemorySearchService;
        const now = new Date().toISOString();

        // Insert test data
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            "sem-1",
            "test-agent",
            "TypeScript provides static type checking for JavaScript applications",
            "TypeScript type checking",
            0.8,
            0,
            '["typescript", "types"]',
            now,
            now,
            0,
            now,
          ],
        );

        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            "sem-2",
            "test-agent",
            "Python is a dynamically typed programming language",
            "Python dynamic typing",
            0.6,
            0,
            '["python"]',
            now,
            now,
            0,
            now,
          ],
        );

        return yield* search.searchSemantic({
          query: "TypeScript",
          agentId: "test-agent",
          limit: 10,
        });
      }),
    );

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.content).toContain("TypeScript");
  });

  it("should search episodic log via FTS5", async () => {
    const results = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const search = yield* MemorySearchService;
        const now = new Date().toISOString();
        const today = now.slice(0, 10);

        yield* db.exec(
          `INSERT INTO episodic_log (id, agent_id, date, content, event_type, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            "ep-1",
            "test-agent",
            today,
            "Successfully deployed the application to production",
            "task-completed",
            now,
          ],
        );

        yield* db.exec(
          `INSERT INTO episodic_log (id, agent_id, date, content, event_type, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            "ep-2",
            "test-agent",
            today,
            "Running unit tests for the core module",
            "task-started",
            now,
          ],
        );

        return yield* search.searchEpisodic({
          query: "deployed production",
          agentId: "test-agent",
          limit: 10,
        });
      }),
    );

    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.content).toContain("deployed");
  });

  it("should return empty array for vector search when no embeddings exist", async () => {
    const results = await run(
      Effect.gen(function* () {
        const search = yield* MemorySearchService;
        return yield* search.searchVector([0.1, 0.2, 0.3], "test-agent", 5);
      }),
    );

    expect(results).toEqual([]);
  });

  it("should find entries by vector similarity (KNN)", async () => {
    const results = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const search = yield* MemorySearchService;
        const now = new Date().toISOString();

        // Store entries with embeddings — v1 is similar to query, v2 is dissimilar
        const embedding1 = Buffer.from(new Float32Array([0.9, 0.1, 0.0]).buffer);
        const embedding2 = Buffer.from(new Float32Array([0.0, 0.1, 0.9]).buffer);
        const embedding3 = Buffer.from(new Float32Array([0.85, 0.15, 0.05]).buffer);

        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [`vec-1`, "test-agent", "Similar entry", "Similar", 0.8, 0, '["a"]', embedding1, now, now, 0, now],
        );
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["vec-2", "test-agent", "Dissimilar entry", "Dissimilar", 0.5, 0, '["b"]', embedding2, now, now, 0, now],
        );
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["vec-3", "test-agent", "Also similar entry", "Also similar", 0.7, 0, '["c"]', embedding3, now, now, 0, now],
        );

        // Query for entries similar to [1.0, 0.0, 0.0]
        return yield* search.searchVector([1.0, 0.0, 0.0], "test-agent", 2);
      }),
    );

    // Should return the 2 most similar entries (vec-1 and vec-3), ordered by similarity
    expect(results.length).toBe(2);
    expect(results[0]!.id).toBe("vec-1"); // Most similar to [1,0,0]
    expect(results[1]!.id).toBe("vec-3"); // Second most similar

    // Regression: the returned entry's own `.embedding` field went through a
    // separate decode path than the cosine-similarity scoring above (which
    // used the buffer correctly) — `new Float32Array(uint8array)` there
    // didn't reinterpret bytes, silently returning 4x too many garbage
    // values. Ordering alone wouldn't catch that; assert the vector itself.
    expect(results[0]!.embedding).toHaveLength(3);
    expect(results[0]!.embedding![0]).toBeCloseTo(0.9, 5);
    expect(results[0]!.embedding![1]).toBeCloseTo(0.1, 5);
    expect(results[0]!.embedding![2]).toBeCloseTo(0.0, 5);
  });

  it("should respect limit in vector search", async () => {
    const results = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const search = yield* MemorySearchService;
        const now = new Date().toISOString();

        for (let i = 0; i < 5; i++) {
          const emb = Buffer.from(new Float32Array([1.0 - i * 0.1, i * 0.1, 0]).buffer);
          yield* db.exec(
            `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [`lim-${i}`, "test-agent", `Entry ${i}`, `E${i}`, 0.5, 0, '[]', emb, now, now, 0, now],
          );
        }

        return yield* search.searchVector([1.0, 0.0, 0.0], "test-agent", 3);
      }),
    );

    expect(results.length).toBe(3);
  });

  it("exposes hasVec0 as boolean false without crashing on default slim install", async () => {
    const hasVec0 = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        return db.hasVec0;
      }),
    );

    expect(typeof hasVec0).toBe("boolean");
    expect(hasVec0).toBe(false);
  });

  it("reports js-cosine telemetry and truncated: false when rows fit within maxScanRows", async () => {
    const res = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const search = yield* MemorySearchService;
        const now = new Date().toISOString();

        for (let i = 0; i < 3; i++) {
          const emb = Buffer.from(new Float32Array([1.0 - i * 0.1, i * 0.1, 0]).buffer);
          yield* db.exec(
            `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [`tel-${i}`, "test-agent", `Entry ${i}`, `E${i}`, 0.5, 0, "[]", emb, now, now, 0, now],
          );
        }

        return yield* search.searchVectorDetailed([1.0, 0.0, 0.0], "test-agent", 2);
      }),
    );

    expect(MAX_VECTOR_SCAN_ROWS).toBe(2000);
    expect(res.meta).toEqual({
      backend: "js-cosine",
      scannedRows: 3,
      truncated: false,
    });
    expect(res.entries.length).toBe(2);
    expect(res.entries[0]!.id).toBe("tel-0");
  });

  it("bounds js-cosine scan to maxScanRows ordered by importance DESC, last_accessed_at DESC", async () => {
    const res = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const search = yield* MemorySearchService;
        const older = "2025-01-01T00:00:00.000Z";
        const newer = "2026-01-01T00:00:00.000Z";

        // Low-importance row with an exact-match embedding — must be excluded by the cap.
        const exactMatch = Buffer.from(new Float32Array([1.0, 0.0, 0.0]).buffer);
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["low-imp-exact", "test-agent", "Low importance exact", "Low", 0.1, 0, "[]", exactMatch, newer, newer, 0, newer],
        );

        // Two medium-importance rows differing only in last_accessed_at.
        const medOlderEmb = Buffer.from(new Float32Array([0.99, 0.01, 0.0]).buffer);
        const medNewerEmb = Buffer.from(new Float32Array([0.8, 0.2, 0.0]).buffer);
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["med-older", "test-agent", "Medium older", "MedOld", 0.5, 0, "[]", medOlderEmb, older, older, 0, older],
        );
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["med-newer", "test-agent", "Medium newer", "MedNew", 0.5, 0, "[]", medNewerEmb, newer, newer, 0, newer],
        );

        // High-importance row — must always be included in the scan window.
        const highEmb = Buffer.from(new Float32Array([0.7, 0.3, 0.0]).buffer);
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["high-imp", "test-agent", "High importance", "High", 0.9, 0, "[]", highEmb, older, older, 0, older],
        );

        return yield* search.searchVectorDetailed([1.0, 0.0, 0.0], "test-agent", 5, {
          maxScanRows: 2,
        });
      }),
    );

    expect(res.meta).toEqual({
      backend: "js-cosine",
      scannedRows: 2,
      truncated: true,
    });
    // Only high-imp (0.9) and med-newer (0.5, newer) are inside the scan window;
    // within those two, med-newer has higher cosine similarity to [1, 0, 0].
    expect(res.entries.map((e) => e.id)).toEqual(["med-newer", "high-imp"]);
  });

  it("uses sqlite-vec backend when hasVec0 is true and semantic_vec table exists", async () => {
    const queries: string[] = [];
    const now = new Date().toISOString();
    const mockDb = {
      hasFTS5: false,
      hasVec0: true,
      query: <T>(sql: string) => {
        queries.push(sql);
        if (sql.includes("sqlite_master")) {
          return Effect.succeed([{ name: "semantic_vec" }] as T[]);
        }
        return Effect.succeed([
          {
            id: "vec-knn-1",
            agent_id: "test-agent",
            content: "Indexed KNN entry",
            summary: "KNN",
            importance: 0.8,
            verified: 0,
            tags: "[]",
            embedding: null,
            created_at: now,
            updated_at: now,
            access_count: 0,
            last_accessed_at: now,
          },
        ] as T[]);
      },
      exec: () => Effect.succeed(0),
      transaction: <T>(fn: (db: typeof mockDb) => Effect.Effect<T, never>) => fn(mockDb),
      close: () => Effect.void,
    };

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const search = yield* MemorySearchService;
        return yield* search.searchVectorDetailed([1.0, 0.0, 0.0], "test-agent", 3);
      }).pipe(
        Effect.provide(
          MemorySearchServiceLive.pipe(
            Layer.provide(Layer.succeed(MemoryDatabase, mockDb)),
          ),
        ),
      ),
    );

    expect(res.meta).toEqual({
      backend: "sqlite-vec",
      scannedRows: 1,
      truncated: false,
    });
    expect(res.entries.map((e) => e.id)).toEqual(["vec-knn-1"]);
    expect(queries.some((q) => q.includes("semantic_vec"))).toBe(true);
  });

  it("falls back to bounded js-cosine when hasVec0 is true but semantic_vec table is absent", async () => {
    const res = await run(
      Effect.gen(function* () {
        const real = yield* MemoryDatabase;
        const now = new Date().toISOString();
        const emb = Buffer.from(new Float32Array([1.0, 0.0, 0.0]).buffer);
        yield* real.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["fb-1", "test-agent", "Fallback entry", "FB", 0.7, 0, "[]", emb, now, now, 0, now],
        );

        const vecEnabledNoTable = { ...real, hasVec0: true };
        return yield* Effect.gen(function* () {
          const search = yield* MemorySearchService;
          return yield* search.searchVectorDetailed([1.0, 0.0, 0.0], "test-agent", 5);
        }).pipe(
          Effect.provide(
            makeMemorySearchServiceLive().pipe(
              Layer.provide(Layer.succeed(MemoryDatabase, vecEnabledNoTable)),
            ),
          ),
        );
      }),
    );

    expect(res.meta).toEqual({
      backend: "js-cosine",
      scannedRows: 1,
      truncated: false,
    });
    expect(res.entries.map((e) => e.id)).toEqual(["fb-1"]);
  });

  it("filters self-capability claims in searchVectorDetailed without costing a result slot", async () => {
    const res = await run(
      Effect.gen(function* () {
        const db = yield* MemoryDatabase;
        const now = new Date().toISOString();
        const emb1 = Buffer.from(new Float32Array([1.0, 0.0, 0.0]).buffer);
        const emb2 = Buffer.from(new Float32Array([0.9, 0.1, 0.0]).buffer);

        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["claim", "test-agent", "I do not have access to tools or files.", "claim", 0.9, 0, "[]", emb1, now, now, 0, now],
        );
        yield* db.exec(
          `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, embedding, created_at, updated_at, access_count, last_accessed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["fact", "test-agent", "The user prefers dark mode.", "fact", 0.8, 0, "[]", emb2, now, now, 0, now],
        );

        return yield* Effect.gen(function* () {
          const search = yield* MemorySearchService;
          return yield* search.searchVectorDetailed([1.0, 0.0, 0.0], "test-agent", 1);
        }).pipe(
          Effect.provide(
            makeMemorySearchServiceLive().pipe(
              Layer.provide(Layer.succeed(MemoryDatabase, db)),
            ),
          ),
        );
      }),
    );

    expect(res.entries.map((e) => e.id)).toEqual(["fact"]);
    expect(res.meta.backend).toBe("js-cosine");
    expect(res.meta.scannedRows).toBe(2);
    expect(res.meta.truncated).toBe(false);
  });
});
