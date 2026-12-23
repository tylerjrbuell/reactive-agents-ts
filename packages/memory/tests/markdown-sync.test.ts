import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MemoryService,
  SemanticMemoryService,
  ProceduralMemoryService,
  MemoryFileSystem,
  MemoryFileSystemLive,
  createMemoryLayer,
  defaultMemoryConfig,
  SYNC_FILE_NAME,
  writeAtomicIfChanged,
  resolveSyncFilePath,
  formatSyncMarkdown,
  parseSyncMarkdown,
  syncMarkdownOnBootstrap,
} from "../src/index.js";
import type {
  DailyLogEntry,
  MemoryId,
  ProceduralEntry,
  SemanticEntry,
} from "../src/types.js";

const makeSemantic = (overrides: Partial<SemanticEntry> = {}): SemanticEntry => ({
  id: "sem-1" as MemoryId,
  agentId: "agent-sync",
  content: "Project uses Effect-TS for typed error handling.",
  summary: "Effect-TS error handling",
  importance: 0.9,
  verified: true,
  pinned: false,
  tags: ["effect", "architecture"],
  createdAt: new Date("2026-01-10T12:00:00.000Z"),
  updatedAt: new Date("2026-01-11T12:00:00.000Z"),
  accessCount: 2,
  lastAccessedAt: new Date("2026-01-12T12:00:00.000Z"),
  ...overrides,
});

const makeProcedural = (
  overrides: Partial<ProceduralEntry> = {},
): ProceduralEntry => ({
  id: "proc-1" as MemoryId,
  agentId: "agent-sync",
  name: "verify-package",
  description: "Run repo verify before handoff.",
  pattern: "bun run repo verify packages/memory",
  successRate: 0.95,
  useCount: 4,
  tags: ["verify"],
  createdAt: new Date("2026-01-05T08:00:00.000Z"),
  updatedAt: new Date("2026-01-06T08:00:00.000Z"),
  ...overrides,
});

const makeEpisodic = (overrides: Partial<DailyLogEntry> = {}): DailyLogEntry => ({
  id: "ep-1" as MemoryId,
  agentId: "agent-sync",
  date: "2026-01-11",
  content: "Completed wave 4.6 sync design",
  eventType: "decision-made",
  createdAt: new Date("2026-01-11T15:30:00.000Z"),
  ...overrides,
});

describe("markdown-sync", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ra-mem-sync-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("defaults markdownSync.enabled to false in defaultMemoryConfig", () => {
    const cfg = defaultMemoryConfig("agent-default");
    expect(cfg.markdownSync).toEqual({ enabled: false });
  });

  it("writeAtomicIfChanged auto-creates nested dirs with owner-only modes and skips identical writes", async () => {
    const target = path.join(tmpRoot, "nested", "agent-a", SYNC_FILE_NAME);
    const first = await writeAtomicIfChanged(target, "hello sync\n");
    expect(first).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("hello sync\n");

    const dirMode = fs.statSync(path.dirname(target)).mode & 0o777;
    const fileMode = fs.statSync(target).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);

    const beforeMtime = fs.statSync(target).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = await writeAtomicIfChanged(target, "hello sync\n");
    expect(second).toBe(false);
    expect(fs.statSync(target).mtimeMs).toBe(beforeMtime);

    const third = await writeAtomicIfChanged(target, "updated sync\n");
    expect(third).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("updated sync\n");

    const dirEntries = fs.readdirSync(path.dirname(target));
    expect(dirEntries).toEqual([SYNC_FILE_NAME]);
  });

  it("MemoryFileSystemLive.writeMarkdown skips rewrite when byte-identical", async () => {
    const basePath = path.join(tmpRoot, "memfs");
    const mdPath = path.join(basePath, "agent-fs", "memory.md");

    await Effect.runPromise(
      Effect.gen(function* () {
        const mfs = yield* MemoryFileSystem;
        yield* mfs.writeMarkdown("agent-fs", "# Agent Memory\n\nFact A\n", basePath);
      }).pipe(Effect.provide(MemoryFileSystemLive)),
    );

    const mtime1 = fs.statSync(mdPath).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));

    await Effect.runPromise(
      Effect.gen(function* () {
        const mfs = yield* MemoryFileSystem;
        yield* mfs.writeMarkdown("agent-fs", "# Agent Memory\n\nFact A\n", basePath);
      }).pipe(Effect.provide(MemoryFileSystemLive)),
    );

    expect(fs.statSync(mdPath).mtimeMs).toBe(mtime1);
  });

  it("formatSyncMarkdown is deterministic and round-trips through parseSyncMarkdown", () => {
    const semantic = [
      makeSemantic({ id: "sem-b" as MemoryId, importance: 0.7, pinned: true, taskId: "t-1", runId: "r-1" }),
      makeSemantic({ id: "sem-a" as MemoryId, importance: 0.9 }),
    ];
    const procedural = [makeProcedural()];
    const episodic = [makeEpisodic()];

    const md1 = formatSyncMarkdown({
      agentId: "agent-sync",
      semantic,
      procedural,
      episodic,
    });
    const md2 = formatSyncMarkdown({
      agentId: "agent-sync",
      semantic: [...semantic].reverse(),
      procedural,
      episodic,
    });

    expect(md1).toBe(md2);
    expect(md1).not.toContain("Generated:");
    expect(md1).toContain("## Semantic");
    expect(md1).toContain("## Procedural");
    expect(md1).toContain("## Episodic");

    const parsed = parseSyncMarkdown(md1);
    expect(parsed.ok).toBe(true);
    expect(parsed.agentId).toBe("agent-sync");
    expect(parsed.warnings).toEqual([]);
    expect(parsed.semantic).toHaveLength(2);
    expect(parsed.semantic[0]!.id).toBe("sem-a" as MemoryId);
    expect(parsed.semantic[1]!.id).toBe("sem-b" as MemoryId);
    expect(parsed.semantic[1]!.pinned).toBe(true);
    expect(parsed.semantic[1]!.taskId).toBe("t-1");
    expect(parsed.semantic[1]!.runId).toBe("r-1");
    expect(parsed.semantic[1]!.updatedAt.toISOString()).toBe("2026-01-11T12:00:00.000Z");
  });

  it("parseSyncMarkdown handles empty, corrupt frontmatter, and partial corrupt blocks without throwing", () => {
    expect(parseSyncMarkdown("")).toEqual({ ok: true, semantic: [], warnings: [] });
    expect(parseSyncMarkdown("   \n")).toEqual({ ok: true, semantic: [], warnings: [] });

    const badFm = parseSyncMarkdown("not frontmatter at all");
    expect(badFm.ok).toBe(false);
    expect(badFm.semantic).toEqual([]);
    expect(badFm.warnings.length).toBeGreaterThan(0);

    const badVersion = parseSyncMarkdown(
      "---\nschemaVersion: 99\nagentId: agent-sync\n---\n\n## Semantic\n",
    );
    expect(badVersion.ok).toBe(false);

    const partial = [
      "---",
      "schemaVersion: 1",
      "agentId: agent-sync",
      "source: sqlite",
      "---",
      "",
      "## Semantic",
      "",
      "### [sem] corrupt-1",
      "<!-- meta {not valid json} -->",
      "Broken entry",
      "",
      "### [sem] valid-1",
      '<!-- meta {"id":"valid-1","importance":0.8,"verified":true,"tags":["ok"],"updatedAt":"2026-02-01T00:00:00.000Z"} -->',
      "**Summary:** Valid summary",
      "Valid durable content.",
      "",
    ].join("\n");

    const parsed = parseSyncMarkdown(partial);
    expect(parsed.ok).toBe(true);
    expect(parsed.warnings.length).toBe(1);
    expect(parsed.semantic).toHaveLength(1);
    expect(parsed.semantic[0]!.id).toBe("valid-1" as MemoryId);
    expect(parsed.semantic[0]!.content).toBe("Valid durable content.");
  });

  it("flush writes deterministic memory-sync.md and repeated flush skips unchanged rewrite", async () => {
    const dbPath = path.join(tmpRoot, "db1", "agent-sync", "memory.db");
    const syncDir = path.join(tmpRoot, "sync1");
    const syncPath = resolveSyncFilePath("agent-sync", syncDir);

    const layer = createMemoryLayer("1", {
      agentId: "agent-sync",
      dbPath,
      markdownSync: { enabled: true, dir: syncDir },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          const proc = yield* ProceduralMemoryService;
          yield* svc.storeSemantic(makeSemantic());
          yield* proc.store(makeProcedural());
          yield* svc.logEpisode(makeEpisodic());
          yield* svc.flush("agent-sync");
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(fs.existsSync(syncPath)).toBe(true);
    const content1 = fs.readFileSync(syncPath, "utf8");
    const mtime1 = fs.statSync(syncPath).mtimeMs;
    expect(content1).toContain("Effect-TS for typed error handling.");
    expect(content1).toContain("verify-package");
    expect(content1).toContain("Completed wave 4.6 sync design");

    await new Promise((resolve) => setTimeout(resolve, 25));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          yield* svc.flush("agent-sync");
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(fs.statSync(syncPath).mtimeMs).toBe(mtime1);
    expect(fs.readFileSync(syncPath, "utf8")).toBe(content1);
  });

  it("fresh bootstrap reconciles memory-sync.md into SQLite idempotently without duplicates", async () => {
    const syncDir = path.join(tmpRoot, "sync-roundtrip");
    const db1Path = path.join(tmpRoot, "db-src", "agent-sync", "memory.db");
    const db2Path = path.join(tmpRoot, "db-dst", "agent-sync", "memory.db");

    const srcLayer = createMemoryLayer("1", {
      agentId: "agent-sync",
      dbPath: db1Path,
      markdownSync: { enabled: true, dir: syncDir },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          yield* svc.storeSemantic(makeSemantic({ id: "sem-rt-1" as MemoryId }));
          yield* svc.storeSemantic(
            makeSemantic({
              id: "sem-rt-2" as MemoryId,
              content: "Second durable fact.",
              summary: "Second fact",
              importance: 0.75,
            }),
          );
          yield* svc.flush("agent-sync");
        }).pipe(Effect.provide(srcLayer)),
      ),
    );

    const dstLayer = createMemoryLayer("1", {
      agentId: "agent-sync",
      dbPath: db2Path,
      markdownSync: { enabled: true, dir: syncDir },
    });

    const rowsAfterTwoBootstraps = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          const sem = yield* SemanticMemoryService;
          const b1 = yield* svc.bootstrap("agent-sync");
          expect(b1.semanticContext).toContain("Effect-TS");
          yield* svc.bootstrap("agent-sync");
          return yield* sem.listByAgent("agent-sync", 100);
        }).pipe(Effect.provide(dstLayer)),
      ),
    );

    expect(rowsAfterTwoBootstraps).toHaveLength(2);
  });

  it("SQLite wins when existing row updatedAt is newer than or equal to markdown", async () => {
    const syncDir = path.join(tmpRoot, "sync-conflict");
    const dbPath = path.join(tmpRoot, "db-conflict", "agent-sync", "memory.db");
    const syncPath = resolveSyncFilePath("agent-sync", syncDir);

    const staleMd = formatSyncMarkdown({
      agentId: "agent-sync",
      semantic: [
        makeSemantic({
          id: "sem-c1" as MemoryId,
          content: "Stale markdown version.",
          updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
        makeSemantic({
          id: "sem-c2" as MemoryId,
          content: "Newer markdown version.",
          updatedAt: new Date("2026-05-01T00:00:00.000Z"),
        }),
      ],
      procedural: [],
      episodic: [],
    });
    await writeAtomicIfChanged(syncPath, staleMd);

    const layer = createMemoryLayer("1", {
      agentId: "agent-sync",
      dbPath,
      markdownSync: { enabled: true, dir: syncDir },
    });

    const [entry1, entry2] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          const sem = yield* SemanticMemoryService;
          yield* svc.storeSemantic(
            makeSemantic({
              id: "sem-c1" as MemoryId,
              content: "Newer SQLite version wins.",
              updatedAt: new Date("2026-03-01T00:00:00.000Z"),
            }),
          );
          yield* svc.storeSemantic(
            makeSemantic({
              id: "sem-c2" as MemoryId,
              content: "Older SQLite version.",
              updatedAt: new Date("2026-02-01T00:00:00.000Z"),
            }),
          );
          yield* svc.bootstrap("agent-sync");
          const r1 = yield* sem.get("sem-c1" as MemoryId);
          const r2 = yield* sem.get("sem-c2" as MemoryId);
          return [r1, r2] as const;
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(entry1.content).toBe("Newer SQLite version wins.");
    expect(entry2.content).toBe("Newer markdown version.");
  });

  it("handles missing or corrupt memory-sync.md safely and filters disallowed claims", async () => {
    const syncDir = path.join(tmpRoot, "sync-corrupt");
    const dbPath = path.join(tmpRoot, "db-corrupt", "agent-sync", "memory.db");
    const syncPath = resolveSyncFilePath("agent-sync", syncDir);

    const layer = createMemoryLayer("1", {
      agentId: "agent-sync",
      dbPath,
      markdownSync: { enabled: true, dir: syncDir },
    });

    // Missing file on bootstrap succeeds cleanly.
    const missingResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          return yield* svc.bootstrap("agent-sync");
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(missingResult.agentId).toBe("agent-sync");

    // Corrupt frontmatter never crashes bootstrap.
    await writeAtomicIfChanged(syncPath, "<<<corrupt>>>\n---\nbad");
    const corruptResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          return yield* svc.bootstrap("agent-sync");
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(corruptResult.agentId).toBe("agent-sync");

    // Cross-agent mismatch is rejected safely.
    const wrongAgentMd = formatSyncMarkdown({
      agentId: "other-agent",
      semantic: [makeSemantic({ id: "sem-wrong" as MemoryId })],
      procedural: [],
      episodic: [],
    });
    await writeAtomicIfChanged(syncPath, wrongAgentMd);
    const mismatch = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sem = yield* SemanticMemoryService;
          return yield* syncMarkdownOnBootstrap({
            agentId: "agent-sync",
            basePath: syncDir,
            semantic: sem,
          });
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(mismatch.ingested).toBe(0);
    expect(mismatch.warnings.some((w) => w.includes("Agent ID mismatch"))).toBe(true);

    // Self-capability claims and tool-gate refusals are skipped.
    const filteredMd = formatSyncMarkdown({
      agentId: "agent-sync",
      semantic: [
        makeSemantic({
          id: "sem-cap" as MemoryId,
          content: "I have no access to your local filesystem.",
        }),
        makeSemantic({
          id: "sem-gate" as MemoryId,
          content: "search was not run: it had no arguments (required: query).",
        }),
        makeSemantic({
          id: "sem-good" as MemoryId,
          content: "SQLite runs in WAL mode.",
        }),
      ],
      procedural: [],
      episodic: [],
    });
    await writeAtomicIfChanged(syncPath, filteredMd);
    const filteredResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sem = yield* SemanticMemoryService;
          const res = yield* syncMarkdownOnBootstrap({
            agentId: "agent-sync",
            basePath: syncDir,
            semantic: sem,
          });
          const rows = yield* sem.listByAgent("agent-sync", 10);
          return { res, rows };
        }).pipe(Effect.provide(layer)),
      ),
    );
    expect(filteredResult.res.ingested).toBe(1);
    expect(filteredResult.res.skipped).toBe(2);
    expect(filteredResult.rows.map((r) => r.id)).toEqual(["sem-good" as MemoryId]);
  });

  it("performs zero sync I/O when markdownSync is disabled (default)", async () => {
    const dbDir = path.join(tmpRoot, "db-disabled");
    const dbPath = path.join(dbDir, "agent-sync", "memory.db");
    const syncPath = resolveSyncFilePath("agent-sync", dbDir);

    // Pre-seed a sync file that must NOT be ingested when disabled.
    const seededMd = formatSyncMarkdown({
      agentId: "agent-sync",
      semantic: [
        makeSemantic({
          id: "sem-must-not-ingest" as MemoryId,
          content: "Should not be loaded when disabled.",
        }),
      ],
      procedural: [],
      episodic: [],
    });
    await writeAtomicIfChanged(syncPath, seededMd);
    const seededMtime = fs.statSync(syncPath).mtimeMs;

    const layer = createMemoryLayer("1", {
      agentId: "agent-sync",
      dbPath,
    });

    const rows = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          const sem = yield* SemanticMemoryService;
          yield* svc.bootstrap("agent-sync");
          yield* svc.storeSemantic(
            makeSemantic({
              id: "sem-local" as MemoryId,
              content: "Stored while sync is disabled.",
            }),
          );
          yield* svc.flush("agent-sync");
          return yield* sem.listByAgent("agent-sync", 20);
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(rows.map((r) => r.id)).toEqual(["sem-local" as MemoryId]);
    expect(fs.statSync(syncPath).mtimeMs).toBe(seededMtime);
    expect(fs.readFileSync(syncPath, "utf8")).toBe(seededMd);
    // Existing memory.md projection is still written on flush.
    expect(fs.existsSync(path.join(dbDir, "agent-sync", "memory.md"))).toBe(true);
  });
});
