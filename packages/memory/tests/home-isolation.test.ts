import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MemoryService,
  createMemoryLayer,
  defaultMemoryConfig,
  defaultUserMemoryPath,
} from "../src/index.js";
import type { MemoryId, SemanticEntry } from "../src/types.js";

const makeSemanticEntry = (agentId: string, id: string, content: string): SemanticEntry => ({
  id: id as MemoryId,
  agentId,
  content,
  summary: content,
  importance: 0.9,
  verified: true,
  tags: ["isolation"],
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  accessCount: 0,
  lastAccessedAt: new Date("2026-01-01T00:00:00.000Z"),
});

describe("REACTIVE_AGENTS_HOME env isolation (#614)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const tmpDirs: string[] = [];

  const mkTmp = (prefix = "ra-mem-iso-"): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    savedEnv.REACTIVE_AGENTS_HOME = process.env.REACTIVE_AGENTS_HOME;
  });

  afterEach(() => {
    if (savedEnv.REACTIVE_AGENTS_HOME === undefined) {
      delete process.env.REACTIVE_AGENTS_HOME;
    } else {
      process.env.REACTIVE_AGENTS_HOME = savedEnv.REACTIVE_AGENTS_HOME;
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redirects defaultUserMemoryPath and defaultMemoryConfig dynamically at call time", () => {
    const homeA = mkTmp("ra-home-a-");
    const homeB = mkTmp("ra-home-b-");
    const realDefaultRoot = path.resolve(os.homedir(), ".reactive-agents");
    const agentId = "iso-agent-path";

    process.env.REACTIVE_AGENTS_HOME = homeA;
    const pathA = defaultUserMemoryPath(agentId);
    const configPathA = defaultMemoryConfig(agentId).dbPath;

    expect(pathA).toBe(path.join(homeA, "memory", agentId, "memory.db"));
    expect(configPathA).toBe(pathA);
    expect(path.resolve(pathA).startsWith(realDefaultRoot + path.sep)).toBe(false);

    // Changing REACTIVE_AGENTS_HOME at runtime must take effect immediately (no caching)
    process.env.REACTIVE_AGENTS_HOME = homeB;
    const pathB = defaultUserMemoryPath(agentId);

    expect(pathB).toBe(path.join(homeB, "memory", agentId, "memory.db"));
    expect(pathB).not.toBe(pathA);
  });

  it("redirects default MemoryService DB, memory.md, and memory-sync.md into REACTIVE_AGENTS_HOME", async () => {
    const isolatedHome = mkTmp("ra-home-svc-");
    const agentId = `iso-svc-${Date.now()}`;
    const realAgentDir = path.join(os.homedir(), ".reactive-agents", "memory", agentId);

    process.env.REACTIVE_AGENTS_HOME = isolatedHome;

    const layer = createMemoryLayer("1", {
      agentId,
      markdownSync: { enabled: true },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          yield* svc.bootstrap(agentId);
          yield* svc.storeSemantic(
            makeSemanticEntry(agentId, "sem-iso-1", "Isolated home fact"),
          );
          yield* svc.flush(agentId);
        }).pipe(Effect.provide(layer)),
      ),
    );

    const isolatedAgentDir = path.join(isolatedHome, "memory", agentId);
    expect(fs.existsSync(path.join(isolatedAgentDir, "memory.db"))).toBe(true);
    expect(fs.existsSync(path.join(isolatedAgentDir, "memory.md"))).toBe(true);
    expect(fs.existsSync(path.join(isolatedAgentDir, "memory-sync.md"))).toBe(true);
    expect(fs.existsSync(realAgentDir)).toBe(false);
  });

  it("resolves :memory: basePath fallback dynamically via REACTIVE_AGENTS_HOME on bootstrap and flush", async () => {
    const homeA = mkTmp("ra-home-inmem-a-");
    const homeB = mkTmp("ra-home-inmem-b-");
    const agentId = `iso-inmem-${Date.now()}`;
    const realAgentDir = path.join(os.homedir(), ".reactive-agents", "memory", agentId);

    process.env.REACTIVE_AGENTS_HOME = homeA;

    const layer = createMemoryLayer("1", {
      agentId,
      dbPath: ":memory:",
      markdownSync: { enabled: true },
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          yield* svc.bootstrap(agentId);
          yield* svc.storeSemantic(
            makeSemanticEntry(agentId, "sem-inmem-1", "In-memory dynamic home fact"),
          );
          yield* svc.flush(agentId);

          // Change REACTIVE_AGENTS_HOME after layer creation to prove call-time resolution
          process.env.REACTIVE_AGENTS_HOME = homeB;
          yield* svc.flush(agentId);
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(fs.existsSync(path.join(homeA, "memory", agentId, "memory.md"))).toBe(true);
    expect(fs.existsSync(path.join(homeA, "memory", agentId, "memory-sync.md"))).toBe(true);
    expect(fs.existsSync(path.join(homeB, "memory", agentId, "memory.md"))).toBe(true);
    expect(fs.existsSync(path.join(homeB, "memory", agentId, "memory-sync.md"))).toBe(true);
    expect(fs.existsSync(realAgentDir)).toBe(false);
  });

  it("does not create a disk directory during bootstrap for :memory: when markdownSync is disabled", async () => {
    const isolatedHome = mkTmp("ra-home-inmem-nodisk-");
    const agentId = `iso-inmem-nodisk-${Date.now()}`;

    process.env.REACTIVE_AGENTS_HOME = isolatedHome;

    const layer = createMemoryLayer("1", {
      agentId,
      dbPath: ":memory:",
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const svc = yield* MemoryService;
          yield* svc.bootstrap(agentId);
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(fs.existsSync(path.join(isolatedHome, "memory"))).toBe(false);
    expect(fs.existsSync(path.join(isolatedHome, "memory", agentId))).toBe(false);
  });
});
