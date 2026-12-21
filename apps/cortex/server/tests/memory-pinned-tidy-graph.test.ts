/**
 * Wave 2.2b server tests:
 * - Pinned Core (`POST /api/memory/:agentId/entries/:id/pin`)
 * - Zero-token Tier-0 `tidyMemory` (`POST /api/memory/:agentId/tidy`, dryRun + live)
 * - Scheduled Tidy policy (`GET/PUT /api/memory/:agentId/tidy-schedule`)
 * - Zettelkasten Graph (`GET /api/memory/:agentId/graph`, `POST/DELETE /api/memory/:agentId/links`)
 * - Chat parity tools (`pin_memory`, `tidy_memory`, `memory_graph`)
 * - Cost cache-savings (`cacheReadTokens`, `cacheWriteTokens`, `estimatedCacheSavingsUsd`)
 * - `buildRunAssessment` (`verificationStatus`, `entropySeries`, `trajectoryShape`)
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import {
  MemoryDatabaseLive,
  MemoryIdSchema,
  SemanticMemoryService,
  SemanticMemoryServiceLive,
  defaultMemoryConfig,
} from "@reactive-agents/memory";
import { applySchema } from "../db/schema.js";
import { memoryRouter } from "../api/memory.js";
import { MemoryInspector } from "../services/memory-inspector.js";
import { makeMemoryChatTools } from "../services/memory-chat-tools.js";
import {
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";
import { rollupOf, runCostBreakdownOf, type CostRunRow, type RawCostEvent } from "../services/cost-rollup.js";
import { buildRunAssessment } from "../services/run-assessment.js";

const AGENT = "bot-tidy-test";

async function seedMemoryDb(dbPath: string, agentId: string): Promise<void> {
  const cfg = { ...defaultMemoryConfig(agentId), dbPath };
  const dbLayer = MemoryDatabaseLive(cfg);
  const semLayer = SemanticMemoryServiceLive.pipe(Layer.provide(dbLayer));
  const now = new Date();

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sem = yield* SemanticMemoryService;
        yield* sem.store({
          id: MemoryIdSchema.make("sem-core"),
          agentId,
          content: "Production deploys always require green CI on dev first.",
          summary: "Deploy gate rule",
          importance: 0.9,
          verified: true,
          tags: ["ops", "release"],
          createdAt: now,
          updatedAt: now,
          accessCount: 3,
          lastAccessedAt: now,
        });
        yield* sem.store({
          id: MemoryIdSchema.make("sem-dup-a"),
          agentId,
          content: "Preferred database engine is SQLite WAL mode.",
          summary: "SQLite WAL",
          importance: 0.8,
          verified: false,
          tags: ["db"],
          createdAt: now,
          updatedAt: now,
          accessCount: 1,
          lastAccessedAt: now,
        });
        yield* sem.store({
          id: MemoryIdSchema.make("sem-dup-b"),
          agentId,
          content: "  preferred database engine is   sqlite wal mode. ",
          summary: "Duplicate SQLite WAL",
          importance: 0.4,
          verified: false,
          tags: ["db"],
          createdAt: now,
          updatedAt: now,
          accessCount: 0,
          lastAccessedAt: now,
        });
        yield* sem.store({
          id: MemoryIdSchema.make("sem-poison"),
          agentId,
          content: "I do not have access to shell-execute or filesystem tools.",
          summary: "Poisoned self-capability claim",
          importance: 0.5,
          verified: false,
          tags: [],
          createdAt: now,
          updatedAt: now,
          accessCount: 0,
          lastAccessedAt: now,
        });
      }).pipe(Effect.provide(Layer.mergeAll(dbLayer, semLayer))),
    ),
  );
}

describe("Wave 2.2b: Memory Pinned Core, Tidy, Zettelkasten Graph & Chat Parity", () => {
  const root = mkdtempSync(join(tmpdir(), "cortex-memory-wave22b-"));
  const dbPathOf = (id: string) => join(root, id, "memory.db");
  const cortexDb = new Database(":memory:");
  applySchema(cortexDb);
  const inspector = new MemoryInspector(dbPathOf);
  const app = memoryRouter(inspector, cortexDb);
  const emitted: Array<{ resource: CortexResourceName; action?: string | undefined; id?: string | undefined }> = [];

  beforeAll(async () => {
    await seedMemoryDb(dbPathOf(AGENT), AGENT);
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });
  });

  afterAll(async () => {
    installResourceEventEmitter(null);
    await inspector.disposeAll();
    cortexDb.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("pins an entry via POST /api/memory/:agentId/entries/:id/pin and emits cortex.resource.changed", async () => {
    emitted.length = 0;
    const res = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/entries/sem-core/pin`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; pinned: boolean };
    expect(body.id).toBe("sem-core");
    expect(body.pinned).toBe(true);
    expect(emitted).toContainEqual({ resource: "memory", action: "pin", id: "sem-core" });
  });

  it("previews tidyMemory with dryRun: true without mutating or emitting, then applies live tidy preserving pinned core", async () => {
    emitted.length = 0;
    const dryRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/tidy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    expect(dryRes.status).toBe(200);
    const dryReport = (await dryRes.json()) as {
      dryRun: boolean;
      deduped: number;
      poisonPurged: number;
      keptPinned: number;
    };
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.deduped).toBe(1);
    expect(dryReport.poisonPurged).toBe(1);
    expect(dryReport.keptPinned).toBe(1);
    expect(emitted.length).toBe(0);

    // Live tidy
    const liveRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/tidy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      }),
    );
    expect(liveRes.status).toBe(200);
    const liveReport = (await liveRes.json()) as {
      dryRun: boolean;
      deduped: number;
      poisonPurged: number;
      keptPinned: number;
      keptSemantic: number;
    };
    expect(liveReport.dryRun).toBe(false);
    expect(liveReport.deduped).toBe(1);
    expect(liveReport.poisonPurged).toBe(1);
    expect(liveReport.keptPinned).toBe(1);
    expect(liveReport.keptSemantic).toBe(2);
    expect(emitted).toContainEqual({ resource: "memory", action: "tidy", id: AGENT });
  });

  it("persists per-bot tidy schedule via GET/PUT /api/memory/:agentId/tidy-schedule", async () => {
    const putRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/tidy-schedule`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          cadence: "weekly",
          maxSemanticEntries: 250,
          episodicRetentionDays: 14,
          scrubPoison: true,
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const getRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/tidy-schedule`),
    );
    expect(getRes.status).toBe(200);
    const { schedule } = (await getRes.json()) as {
      schedule: { enabled: boolean; cadence: string; maxSemanticEntries: number; episodicRetentionDays: number };
    };
    expect(schedule.enabled).toBe(true);
    expect(schedule.cadence).toBe("weekly");
    expect(schedule.maxSemanticEntries).toBe(250);
    expect(schedule.episodicRetentionDays).toBe(14);
  });

  it("reads and mutates Zettelkasten graph via /graph and /links with cortex.resource.changed", async () => {
    emitted.length = 0;
    const addRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "sem-core", target: "sem-dup-a", type: "supports", strength: 0.9 }),
      }),
    );
    expect(addRes.status).toBe(200);
    expect(emitted).toContainEqual({ resource: "memory", action: "link", id: AGENT });

    const graphRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/graph?startId=sem-core&depth=2`),
    );
    expect(graphRes.status).toBe(200);
    const graph = (await graphRes.json()) as {
      nodes: Array<{ id: string; pinned: boolean }>;
      edges: Array<{ source: string; target: string; type: string }>;
    };
    expect(graph.nodes.map((n) => n.id).sort()).toEqual(["sem-core", "sem-dup-a"]);
    expect(graph.edges.length).toBe(1);
    expect(graph.edges[0]?.type).toBe("supports");

    const delRes = await app.handle(
      new Request(`http://localhost/api/memory/${AGENT}/links`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "sem-core", target: "sem-dup-a" }),
      }),
    );
    expect(delRes.status).toBe(200);
    expect(emitted).toContainEqual({ resource: "memory", action: "unlink", id: AGENT });
  });

  it("exposes Chat parity tools (pin_memory, tidy_memory, memory_graph) backed by MemoryInspector", async () => {
    const tools = makeMemoryChatTools({ inspector, db: cortexDb });
    expect(tools.map((t) => t.definition.name)).toEqual([
      "pin_memory",
      "tidy_memory",
      "memory_graph",
    ]);

    const pinTool = tools.find((t) => t.definition.name === "pin_memory")!;
    const pinOut = (await Effect.runPromise(
      pinTool.handler({ agentId: AGENT, entryId: "sem-dup-a", pinned: true }),
    )) as { id: string; pinned: boolean };
    expect(pinOut.id).toBe("sem-dup-a");
    expect(pinOut.pinned).toBe(true);

    const tidyTool = tools.find((t) => t.definition.name === "tidy_memory")!;
    const tidyOut = (await Effect.runPromise(
      tidyTool.handler({ agentId: AGENT, dryRun: true }),
    )) as { keptPinned: number; dryRun: boolean };
    expect(tidyOut.dryRun).toBe(true);
    expect(tidyOut.keptPinned).toBe(2);

    const graphTool = tools.find((t) => t.definition.name === "memory_graph")!;
    const graphOut = (await Effect.runPromise(
      graphTool.handler({ agentId: AGENT }),
    )) as { nodes: unknown[] };
    expect(graphOut.nodes.length).toBe(2);
  });
});

describe("Wave 2.2b: Cost cache-savings & RunAssessment intelligence", () => {
  it("computes cacheReadTokens, cacheWriteTokens, and estimatedCacheSavingsUsd honestly", () => {
    const run: CostRunRow = {
      runId: "r-cache",
      agentId: "bot-1",
      startedAt: Date.now(),
      costUsd: 0.05,
      costComplete: true,
      tokensUsed: 11_000,
      provider: "anthropic",
      model: "claude-sonnet-4",
    };
    const events: RawCostEvent[] = [
      {
        runId: "r-cache",
        type: "LLMExchangeEmitted",
        purpose: "think",
        provider: "anthropic",
        model: "claude-sonnet-4",
        tokensIn: 10_000,
        tokensOut: 1_000,
        tokensTotal: 11_000,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        costUsd: 0.05,
        priceSource: "table",
      },
    ];
    const bd = runCostBreakdownOf(run, events);
    expect(bd.totals.cacheReadTokens).toBe(8_000);
    expect(bd.totals.cacheWriteTokens).toBe(1_000);
    expect(bd.totals.estimatedCacheSavingsUsd).toBeGreaterThan(0);

    const rollup = rollupOf({
      runs: [run],
      events,
      days: 30,
      limit: 100,
      capped: false,
      agentNames: new Map([["bot-1", "Bot 1"]]),
      now: Date.now(),
    });
    expect(rollup.totals.cacheReadTokens).toBe(8_000);
    expect(rollup.totals.cacheWriteTokens).toBe(1_000);
    expect(rollup.totals.estimatedCacheSavingsUsd).toBeGreaterThan(0);

    // Local ($0) run must report 0 savings (never fabricated).
    const localRun: CostRunRow = { ...run, runId: "r-local", costUsd: 0, provider: "ollama", model: "qwen3:8b" };
    const localBd = runCostBreakdownOf(localRun, [
      { ...events[0]!, runId: "r-local", provider: "ollama", model: "qwen3:8b", costUsd: 0 },
    ]);
    expect(localBd.totals.estimatedCacheSavingsUsd).toBe(0);
  });

  it("extracts entropySeries, trajectoryShape, and honest verificationStatus in buildRunAssessment", () => {
    const res = buildRunAssessment({
      runId: "r-intel",
      runRow: {
        status: "completed",
        started_at: 1000,
        completed_at: 4000,
        iteration_count: 3,
        tokens_used: 500,
        cost_usd: 0.01,
        strategy: "reactive",
      },
      events: [
        { type: "EntropyScored", payload: { composite: 0.62, trajectory: { shape: "converging" } } },
        { type: "EntropyScored", payload: { composite: 0.34, trajectory: { shape: "converging" } } },
        { type: "VerificationCompleted", payload: { passed: true } },
      ],
      storedReceipt: { verdict: "tool-grounded", confidence: 0.92 },
    });
    expect(res.verificationStatus).toBe("verified");
    expect(res.entropySeries).toEqual([0.62, 0.34]);
    expect(res.trajectoryShape).toBe("converging");

    const skipped = buildRunAssessment({
      runId: "r-legacy",
      runRow: { status: "completed", started_at: 1000, completed_at: 2000 },
      events: [],
      storedReceipt: null,
    });
    expect(skipped.verificationStatus).toBe("skipped");
    expect(skipped.entropySeries).toEqual([]);
    expect(skipped.trajectoryShape).toBeNull();
  });
});
