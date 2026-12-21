import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Layer } from "effect";
import { Database } from "@reactive-agents/runtime-shim";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  MemoryDatabase,
  MemoryDatabaseLive,
  SemanticMemoryService,
  SemanticMemoryServiceLive,
  tidyMemory,
} from "../src/index.js";
import type { MemoryId, SemanticEntry } from "../src/types.js";
import { defaultMemoryConfig } from "../src/types.js";

const DAY_MS = 86_400_000;

const isoDaysAgo = (days: number): string =>
  new Date(Date.now() - days * DAY_MS).toISOString();

const makeEntry = (
  id: string,
  agentId: string,
  content: string,
  overrides?: Partial<SemanticEntry>,
): SemanticEntry => {
  const now = new Date();
  return {
    id: id as MemoryId,
    agentId,
    content,
    summary: content.slice(0, 60),
    importance: 0.5,
    verified: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
    accessCount: 0,
    lastAccessedAt: now,
    ...overrides,
  };
};

describe("Pinned Core & tidyMemory", () => {
  let tmpDir: string;

  const setupDbPath = () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-memory-tidy-"));
    return path.join(tmpDir, "memory.db");
  };

  afterEach(() => {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  const makeLayer = (dbPath: string, agentId = "agent-a") => {
    const dbLayer = MemoryDatabaseLive({ ...defaultMemoryConfig(agentId), dbPath });
    const semanticLayer = SemanticMemoryServiceLive.pipe(Layer.provide(dbLayer));
    return Layer.mergeAll(dbLayer, semanticLayer);
  };

  const insertEpisodic = (
    db: MemoryDatabase["Type"],
    id: string,
    agentId: string,
    content: string,
    daysAgo: number,
  ) =>
    db.exec(
      `INSERT INTO episodic_log (id, agent_id, date, content, event_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, agentId, isoDaysAgo(daysAgo).slice(0, 10), content, "observation", isoDaysAgo(daysAgo)],
    );

  const insertZettelLink = (
    db: MemoryDatabase["Type"],
    sourceId: string,
    targetId: string,
    strength = 0.8,
  ) =>
    db.exec(
      `INSERT INTO zettel_links (source_id, target_id, strength, type, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [sourceId, targetId, strength, "related", new Date().toISOString()],
    );

  it("migrates legacy semantic_memory tables lacking pinned column idempotently", async () => {
    const dbPath = setupDbPath();

    // Create a legacy DB without the `pinned` column
    const raw = new Database(dbPath, { create: true });
    raw.exec(`
      CREATE TABLE semantic_memory (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        content TEXT NOT NULL,
        summary TEXT NOT NULL,
        importance REAL NOT NULL DEFAULT 0.5,
        verified INTEGER NOT NULL DEFAULT 0,
        tags TEXT NOT NULL DEFAULT '[]',
        embedding BLOB,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT NOT NULL
      );
    `);
    const now = new Date().toISOString();
    raw.prepare(
      `INSERT INTO semantic_memory (id, agent_id, content, summary, importance, verified, tags, created_at, updated_at, access_count, last_accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("legacy-1", "agent-a", "Legacy fact preserved", "Legacy fact", 0.7, 0, "[]", now, now, 0, now);
    raw.close();

    // Open twice through MemoryDatabaseLive — must migrate idempotently and keep data
    for (let i = 0; i < 2; i++) {
      const entry = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const svc = yield* SemanticMemoryService;
            return yield* svc.get("legacy-1" as MemoryId);
          }).pipe(Effect.provide(makeLayer(dbPath))),
        ),
      );
      expect(entry.content).toBe("Legacy fact preserved");
      expect(entry.pinned).toBe(false);
    }
  });

  it("supports setPinned and listPinned ordered by importance DESC, updated_at DESC", async () => {
    const dbPath = setupDbPath();
    const layer = makeLayer(dbPath);

    const pinned = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* SemanticMemoryService;
          yield* svc.store(makeEntry("s1", "agent-a", "Pinned low", { importance: 0.4, updatedAt: new Date(isoDaysAgo(1)) }));
          yield* svc.store(makeEntry("s2", "agent-a", "Pinned high old", { importance: 0.9, updatedAt: new Date(isoDaysAgo(5)) }));
          yield* svc.store(makeEntry("s3", "agent-a", "Pinned high new", { importance: 0.9, updatedAt: new Date(isoDaysAgo(1)) }));
          yield* svc.store(makeEntry("s4", "agent-a", "Unpinned very high", { importance: 1.0 }));
          yield* svc.setPinned("s1" as MemoryId, true);
          yield* svc.setPinned("s2" as MemoryId, true);
          yield* svc.setPinned("s3" as MemoryId, true);
          yield* svc.setPinned("s1" as MemoryId, true); // idempotent
          return yield* svc.listPinned("agent-a", 2);
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(pinned.map((e) => e.id)).toEqual(["s3", "s2"]);

    // Unpinning removes it from listPinned
    const afterUnpin = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* SemanticMemoryService;
          yield* svc.setPinned("s3" as MemoryId, false);
          return yield* svc.listPinned("agent-a");
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(afterUnpin.map((e) => e.id)).toEqual(["s2", "s1"]);
  });

  it("dryRun: true reports exact counts without mutating SQLite rows", async () => {
    const dbPath = setupDbPath();
    const layer = makeLayer(dbPath);

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* MemoryDatabase;
          const svc = yield* SemanticMemoryService;

          yield* svc.store(makeEntry("keep-1", "agent-a", "Postgres runs on port 5432 in staging.", { importance: 0.8 }));
          yield* svc.store(makeEntry("dup-1", "agent-a", "  Postgres runs on   port 5432 in staging. ", { importance: 0.3 }));
          yield* svc.store(makeEntry("poison-1", "agent-a", "I do not have access to web-search in this environment.", { importance: 0.6 }));
          yield* svc.store(
            makeEntry("stale-1", "agent-a", "Minor transient observation.", {
              importance: 0.2,
              accessCount: 0,
              updatedAt: new Date(isoDaysAgo(120)),
              lastAccessedAt: new Date(isoDaysAgo(120)),
            }),
          );
          yield* insertEpisodic(db, "ep-old", "agent-a", "Old episodic event", 45);
          yield* insertEpisodic(db, "ep-new", "agent-a", "Recent episodic event", 2);
          yield* insertZettelLink(db, "keep-1", "ghost-id");

          const report = yield* tidyMemory("agent-a", { dryRun: true });
          const semCount = yield* db.query<{ c: number }>("SELECT COUNT(*) AS c FROM semantic_memory");
          const epCount = yield* db.query<{ c: number }>("SELECT COUNT(*) AS c FROM episodic_log");
          const linkCount = yield* db.query<{ c: number }>("SELECT COUNT(*) AS c FROM zettel_links");

          return { report, semCount: semCount[0]!.c, epCount: epCount[0]!.c, linkCount: linkCount[0]!.c };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(result.report.dryRun).toBe(true);
    expect(result.report.deduped).toBe(1);
    expect(result.report.poisonPurged).toBe(1);
    expect(result.report.prunedStaleSemantic).toBe(1);
    expect(result.report.expiredEpisodic).toBe(1);
    expect(result.report.orphanLinksRemoved).toBe(1);
    expect(result.report.keptSemantic).toBe(1);
    expect(result.report.keptEpisodic).toBe(1);
    expect(result.report.estimatedCharsFreed).toBeGreaterThan(0);

    // Zero mutations in SQLite
    expect(result.semCount).toBe(4);
    expect(result.epCount).toBe(2);
    expect(result.linkCount).toBe(1);
  });

  it("deduplicates semantic notes keeping highest-importance or pinned copy", async () => {
    const dbPath = setupDbPath();
    const layer = makeLayer(dbPath);

    const { report, remaining } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* SemanticMemoryService;
          // Group 1: pinned low-importance wins over unpinned high-importance
          yield* svc.store(makeEntry("g1-pin", "agent-a", "Deploy target is us-east-1.", { importance: 0.3, pinned: true }));
          yield* svc.store(makeEntry("g1-hi", "agent-a", "  deploy TARGET is   us-east-1. ", { importance: 0.9, pinned: false }));
          // Group 2: unpinned high-importance wins over unpinned low-importance
          yield* svc.store(makeEntry("g2-lo", "agent-a", "CI runs on ubuntu-latest", { importance: 0.4 }));
          yield* svc.store(makeEntry("g2-hi", "agent-a", "CI   runs on Ubuntu-Latest", { importance: 0.85 }));

          const report = yield* tidyMemory("agent-a");
          const remaining = yield* svc.listByAgent("agent-a");
          return { report, remaining };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(report.deduped).toBe(2);
    expect(report.keptSemantic).toBe(2);
    expect(report.keptPinned).toBe(1);
    expect(remaining.map((e) => e.id).sort()).toEqual(["g1-pin", "g2-hi"]);
  });

  it("prunes expired episodic and stale semantic entries while strictly preserving pinned entries even over maxSemanticEntries", async () => {
    const dbPath = setupDbPath();
    const layer = makeLayer(dbPath);

    const { report, remainingSem, remainingEp } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* MemoryDatabase;
          const svc = yield* SemanticMemoryService;

          const oldDate = new Date(isoDaysAgo(180));
          // Two old, low-importance, unaccessed PINNED entries — exceed maxSemanticEntries: 1
          yield* svc.store(makeEntry("pin-1", "agent-a", "Core identity rule one.", { importance: 0.1, accessCount: 0, pinned: true, updatedAt: oldDate, lastAccessedAt: oldDate }));
          yield* svc.store(makeEntry("pin-2", "agent-a", "Core identity rule two.", { importance: 0.1, accessCount: 0, pinned: true, updatedAt: oldDate, lastAccessedAt: oldDate }));
          // Unpinned stale entry
          yield* svc.store(makeEntry("stale-unpin", "agent-a", "Old unimportant note.", { importance: 0.2, accessCount: 0, updatedAt: oldDate, lastAccessedAt: oldDate }));
          // Unpinned fresh entry — capped because pinned already exceeds maxSemanticEntries: 1
          yield* svc.store(makeEntry("fresh-unpin", "agent-a", "Recent unpinned fact.", { importance: 0.9, accessCount: 5 }));

          // Episodic: 1 expired, 3 fresh, maxEpisodicEntries: 2
          yield* insertEpisodic(db, "ep-expired", "agent-a", "Very old log", 60);
          yield* insertEpisodic(db, "ep-1", "agent-a", "Log 1", 10);
          yield* insertEpisodic(db, "ep-2", "agent-a", "Log 2", 5);
          yield* insertEpisodic(db, "ep-3", "agent-a", "Log 3", 1);

          const report = yield* tidyMemory("agent-a", {
            maxSemanticEntries: 1,
            maxEpisodicEntries: 2,
            episodicRetentionDays: 30,
            staleSemanticDays: 90,
          });
          const remainingSem = yield* svc.listByAgent("agent-a");
          const remainingEp = yield* db.query<{ id: string }>("SELECT id FROM episodic_log ORDER BY id");
          return { report, remainingSem, remainingEp: remainingEp.map((r) => r.id) };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(report.keptPinned).toBe(2);
    expect(report.keptSemantic).toBe(2);
    expect(report.prunedStaleSemantic).toBe(1);
    expect(report.cappedSemantic).toBe(1);
    expect(remainingSem.map((e) => e.id).sort()).toEqual(["pin-1", "pin-2"]);

    expect(report.expiredEpisodic).toBe(1);
    expect(report.cappedEpisodic).toBe(1);
    expect(report.keptEpisodic).toBe(2);
    expect(remainingEp).toEqual(["ep-2", "ep-3"]);
  });

  it("scrubPoison retroactively purges capability-claim and tool-gate-refusal entries while keeping valid facts and pinned entries", async () => {
    const dbPath = setupDbPath();
    const layer = makeLayer(dbPath);

    const { report, remaining } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* SemanticMemoryService;
          yield* svc.store(makeEntry("valid-1", "agent-a", "The billing service uses Stripe webhooks for renewals.", { importance: 0.7 }));
          yield* svc.store(makeEntry("cap-poison", "agent-a", "I do not have access to web-search in this environment.", { importance: 0.8 }));
          yield* svc.store(makeEntry("gate-poison", "agent-a", "web_search was not run: it had no arguments (required: query).", { importance: 0.8 }));
          yield* svc.store(makeEntry("pin-guard", "agent-a", "I do not have access to web-search enabled per operator policy.", { importance: 0.8, pinned: true }));

          const report = yield* tidyMemory("agent-a", { scrubPoison: true });
          const remaining = yield* svc.listByAgent("agent-a");
          return { report, remaining };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(report.poisonPurged).toBe(2);
    expect(report.keptSemantic).toBe(2);
    expect(remaining.map((e) => e.id).sort()).toEqual(["pin-guard", "valid-1"]);
  });

  it("cleanOrphanLinks removes dangling Zettelkasten links including links to pruned entries", async () => {
    const dbPath = setupDbPath();
    const layer = makeLayer(dbPath);

    const { report, links } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* MemoryDatabase;
          const svc = yield* SemanticMemoryService;
          yield* svc.store(makeEntry("a", "agent-a", "Fact A about TypeScript.", { importance: 0.8 }));
          yield* svc.store(makeEntry("b", "agent-a", "Fact B about Effect.", { importance: 0.8 }));
          yield* svc.store(makeEntry("poison", "agent-a", "I do not have access to web-search.", { importance: 0.5 }));

          yield* insertZettelLink(db, "a", "b"); // valid
          yield* insertZettelLink(db, "a", "missing-target"); // already dangling
          yield* insertZettelLink(db, "missing-source", "b"); // already dangling
          yield* insertZettelLink(db, "a", "poison"); // becomes dangling after poison purge

          const report = yield* tidyMemory("agent-a", { scrubPoison: true, cleanOrphanLinks: true });
          const links = yield* db.query<{ source_id: string; target_id: string }>(
            "SELECT source_id, target_id FROM zettel_links",
          );
          return { report, links };
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(report.poisonPurged).toBe(1);
    expect(report.orphanLinksRemoved).toBe(3);
    expect(links).toEqual([{ source_id: "a", target_id: "b" }]);
  });
});
