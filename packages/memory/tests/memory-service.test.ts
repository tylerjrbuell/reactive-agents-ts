import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import {
  MemoryService,
  MemoryServiceLive,
  MemoryDatabase,
  MemoryDatabaseLive,
  WorkingMemoryService,
  WorkingMemoryServiceLive,
  EpisodicMemoryServiceLive,
  ProceduralMemoryServiceLive,
  MemoryFileSystem,
  MemoryFileSystemLive,
  ZettelkastenServiceLive,
  CompactionService,
  MemoryExtractor,
  createMemoryLayer,
} from "../src/index.js";
import { makeSemanticMemoryServiceLive } from "../src/services/semantic-memory.js";
import { defaultMemoryConfig } from "../src/types.js";
import type { SemanticEntry, DailyLogEntry, WorkingMemoryItem, MemoryId, SessionSnapshot } from "../src/types.js";
import * as fs from "node:fs";
import * as path from "node:path";

const TEST_DB_DIR = "/tmp/test-memory-svc-db";
const TEST_DB = path.join(TEST_DB_DIR, "memory-svc.db");

describe("MemoryService", () => {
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
    try {
      fs.rmSync(".reactive-agents", { recursive: true });
    } catch {
      /* ignore */
    }
  });

  const layer = createMemoryLayer("1", {
    agentId: "test-agent",
    dbPath: TEST_DB,
  });

  const run = <A, E>(effect: Effect.Effect<A, E, MemoryService>) =>
    Effect.runPromise(
      Effect.scoped(effect.pipe(Effect.provide(layer))),
    );

  it("should bootstrap and return MemoryBootstrapResult", async () => {
    const result = await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        return yield* svc.bootstrap("test-agent");
      }),
    );

    expect(result.agentId).toBe("test-agent");
    expect(result.tier).toBe("1");
    expect(result.recentEpisodes).toEqual([]);
    expect(result.activeWorkflows).toEqual([]);
    expect(result.workingMemory).toEqual([]);
    expect(result.bootstrappedAt).toBeInstanceOf(Date);
  });

  it("should add to working memory", async () => {
    const items = await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        const item: WorkingMemoryItem = {
          id: "wm-1" as MemoryId,
          content: "Remember this",
          importance: 0.7,
          addedAt: new Date(),
          source: { type: "system", id: "test" },
        };
        yield* svc.addToWorking(item);
        return yield* svc.getWorking();
      }),
    );

    expect(items.length).toBe(1);
    expect(items[0]!.content).toBe("Remember this");
  });

  it("should store semantic entry and retrieve it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        const entry: SemanticEntry = {
          id: "sem-1" as MemoryId,
          agentId: "test-agent",
          content: "Effect-TS uses algebraic effects for type-safe composition",
          summary: "Effect-TS algebraic effects",
          importance: 0.8,
          verified: false,
          tags: ["effect-ts"],
          createdAt: new Date(),
          updatedAt: new Date(),
          accessCount: 0,
          lastAccessedAt: new Date(),
        };
        return yield* svc.storeSemantic(entry);
      }),
    );

    expect(result).toBe("sem-1" as MemoryId);
  });

  it("should log episodic event", async () => {
    const result = await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        const entry: DailyLogEntry = {
          id: "ep-1" as MemoryId,
          agentId: "test-agent",
          date: new Date().toISOString().slice(0, 10),
          content: "Started building memory package",
          eventType: "task-started",
          createdAt: new Date(),
        };
        return yield* svc.logEpisode(entry);
      }),
    );

    expect(result).toBe("ep-1" as MemoryId);
  });

  // #295: the runtime reasoning bridge writes these two self-improvement
  // event types; the schema must admit them (compaction already filters on them).
  it("should log strategy-outcome and reflexion-critique episodes", async () => {
    const ids = await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        const base = {
          agentId: "test-agent",
          date: new Date().toISOString().slice(0, 10),
          content: "self-improvement episode",
          createdAt: new Date(),
        };
        const a = yield* svc.logEpisode({ ...base, id: "ep-so" as MemoryId, eventType: "strategy-outcome" });
        const b = yield* svc.logEpisode({ ...base, id: "ep-rc" as MemoryId, eventType: "reflexion-critique" });
        return [a, b];
      }),
    );

    expect(ids).toEqual(["ep-so", "ep-rc"] as MemoryId[]);
  });

  it("should save session snapshot", async () => {
    await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        const snapshot: SessionSnapshot = {
          id: "session-1",
          agentId: "test-agent",
          messages: [{ role: "user", content: "test" }],
          summary: "Test session",
          keyDecisions: [],
          taskIds: [],
          startedAt: new Date(),
          endedAt: new Date(),
          totalCost: 0,
          totalTokens: 0,
        };
        yield* svc.snapshot(snapshot);
      }),
    );
    // If we get here without error, the test passes
    expect(true).toBe(true);
  });

  it("should flush memory to markdown", async () => {
    await run(
      Effect.gen(function* () {
        const svc = yield* MemoryService;
        // Store something first
        const entry: SemanticEntry = {
          id: "sem-flush" as MemoryId,
          agentId: "test-agent",
          content: "Important fact to persist",
          summary: "Important fact",
          importance: 0.9,
          verified: true,
          tags: ["test"],
          createdAt: new Date(),
          updatedAt: new Date(),
          accessCount: 0,
          lastAccessedAt: new Date(),
        };
        yield* svc.storeSemantic(entry);
        yield* svc.flush("test-agent");
      }),
    );

    // Check that the markdown file was created alongside the SQLite db
    // (memory.md must co-locate with dbPath's directory, not a hardcoded
    // cwd-relative path — see memory-service.ts basePath derivation).
    const mdPath = path.join(TEST_DB_DIR, "test-agent", "memory.md");
    const exists = fs.existsSync(mdPath);
    expect(exists).toBe(true);

    if (exists) {
      const content = fs.readFileSync(mdPath, "utf8");
      expect(content).toContain("Agent Memory");
    }
  });

  it("should read semantic_memory only once during bootstrap when EventBus and taskId are provided", async () => {
    const config = { ...defaultMemoryConfig("test-agent"), dbPath: TEST_DB };
    const queries: string[] = [];

    const spyDbLayer = Layer.effect(
      MemoryDatabase,
      Effect.gen(function* () {
        const inner = yield* MemoryDatabase;
        return {
          ...inner,
          query: (sql: string, params?: unknown[]) => {
            queries.push(sql);
            return inner.query(sql, params);
          },
        };
      }),
    ).pipe(Layer.provide(MemoryDatabaseLive(config)));

    const servicesLayer = Layer.mergeAll(
      WorkingMemoryServiceLive(config.working.capacity),
      makeSemanticMemoryServiceLive(config.selfNames),
      EpisodicMemoryServiceLive,
      ProceduralMemoryServiceLive,
      MemoryFileSystemLive,
      ZettelkastenServiceLive,
    ).pipe(Layer.provide(spyDbLayer));

    const testLayer = MemoryServiceLive(config).pipe(
      Layer.provide(servicesLayer),
      Layer.provideMerge(EventBusLive),
    );

    const recalledEvents: Array<{ _tag: string; tier?: string; items?: unknown[] }> = [];

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eb = yield* EventBus;
          yield* eb.on("MemoryRecalled", (e) => {
            recalledEvents.push(e as { _tag: string; tier?: string; items?: unknown[] });
            return Effect.void;
          });
          const svc = yield* MemoryService;
          yield* svc.storeSemantic({
            id: "sem-b1" as MemoryId,
            agentId: "test-agent",
            content: "Cached fact one",
            summary: "Cached fact one",
            importance: 0.9,
            verified: true,
            tags: ["perf"],
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            accessCount: 0,
            lastAccessedAt: new Date("2026-01-01T00:00:00.000Z"),
          });
          queries.length = 0;
          return yield* svc.bootstrap("test-agent", "task-perf-1");
        }).pipe(Effect.provide(testLayer)),
      ),
    );

    const semanticReads = queries.filter((q) => q.includes("FROM semantic_memory"));
    expect(semanticReads).toHaveLength(1);
    expect(result.semanticContext).toContain("Cached fact one");
    expect(result.semanticContext).not.toContain("> Generated:");
    expect(recalledEvents.some((e) => e.tier === "semantic")).toBe(true);
  });

  it("createMemoryLayer exposes flattened services and shares one WorkingMemoryService instance", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          const working = yield* WorkingMemoryService;
          const fsSvc = yield* MemoryFileSystem;
          const compaction = yield* CompactionService;
          const extractor = yield* MemoryExtractor;

          yield* svc.addToWorking({
            id: "wm-shared" as MemoryId,
            content: "shared working item",
            importance: 0.8,
            addedAt: new Date(),
            source: { type: "system", id: "test" },
          });

          const items = yield* working.get();
          return {
            workingCount: items.length,
            firstContent: items[0]?.content,
            hasFs: typeof fsSvc.writeMarkdown === "function",
            hasCompaction: typeof compaction.compact === "function",
            hasExtractor: typeof extractor.extractFromConversation === "function",
          };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(result.workingCount).toBe(1);
    expect(result.firstContent).toBe("shared working item");
    expect(result.hasFs).toBe(true);
    expect(result.hasCompaction).toBe(true);
    expect(result.hasExtractor).toBe(true);
  });
});
