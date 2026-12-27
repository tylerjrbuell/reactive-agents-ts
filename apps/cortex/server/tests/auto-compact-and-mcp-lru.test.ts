// Run: bun run repo test apps/cortex/server/tests/auto-compact-and-mcp-lru.test.ts
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer } from "effect";
import { ToolService } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { appendChatTurn, createChatSession } from "../db/chat-queries.js";
import { upsertMcpServer } from "../db/mcp-queries.js";
import {
  DEFAULT_AUTO_COMPACT_THRESHOLD_PCT,
  computeInputBudget,
  maybeAutoCompactBeforeTurn,
  shouldAutoCompact,
} from "../services/auto-compact.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import {
  DEFAULT_IDLE_MCP_EVICT_TURNS,
  McpSchemaLruTracker,
  evictIdleMcpServersLive,
} from "../services/mcp-schema-lru.js";

describe("Pre-turn auto-compact at 75-80% of input budget", () => {
  const db = new Database(":memory:");
  applySchema(db);
  afterAll(() => db.close());

  it("computes input budget as window - outputReserve and triggers at >= 78% by default", () => {
    // 32K local window with 4K max output -> 28K input budget
    expect(computeInputBudget(32_000, 4_000)).toBe(28_000);
    // 22,400 / 28,000 = 80% -> triggers
    const high = shouldAutoCompact({
      tokensUsed: 22_400,
      windowTokens: 32_000,
      maxOutputTokens: 4_000,
      compactableCount: 4,
    });
    expect(high.trigger).toBe(true);
    expect(high.inputBudget).toBe(28_000);
    expect(high.inputUtilizationPct).toBe(80);
    expect(DEFAULT_AUTO_COMPACT_THRESHOLD_PCT).toBeGreaterThanOrEqual(75);
    expect(DEFAULT_AUTO_COMPACT_THRESHOLD_PCT).toBeLessThanOrEqual(80);

    // 19,000 / 28,000 = 68% -> does not trigger yet
    const low = shouldAutoCompact({
      tokensUsed: 19_000,
      windowTokens: 32_000,
      maxOutputTokens: 4_000,
      compactableCount: 4,
    });
    expect(low.trigger).toBe(false);

    // Explicit opt-out (`autoCompact: false`) suppresses automatic compaction
    const optedOut = shouldAutoCompact({
      autoCompact: false,
      tokensUsed: 25_000,
      windowTokens: 32_000,
      maxOutputTokens: 4_000,
      compactableCount: 4,
    });
    expect(optedOut.trigger).toBe(false);
  }, 15000);

  it("maybeAutoCompactBeforeTurn compacts high-context sessions and preserves pinned tools, skills & facts metadata", async () => {
    const sid = createChatSession(db, {
      name: "Auto-compact test",
      agentConfig: { provider: "ollama", model: "qwen3:8b", toolPosture: "auto", maxTokens: 4000 },
    });
    appendChatTurn(db, { sessionId: sid, role: "user", content: "First question", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId: sid,
      role: "assistant",
      content: "Long reply",
      tokensUsed: 24_000,
      context: { tokensUsed: 24_000, windowTokens: 32_000, utilizationPct: 75, level: "high" },
    });

    let ran = 0;
    const res = await maybeAutoCompactBeforeTurn({
      db,
      sessionId: sid,
      cfg: { maxTokens: 4000 },
      runCompact: async () => {
        ran += 1;
        return { compacted: 2, compaction: { tokensBefore: 24_000, tokensAfter: 8_000, count: 2 } };
      },
    });
    expect(ran).toBe(1);
    expect(res).toEqual({
      compacted: 2,
      tokensBefore: 24_000,
      tokensAfter: 8_000,
      kept: ["pinned tools", "skills", "facts"],
      reason: "auto-compact",
    });

    // Respects autoCompact: false toggle
    const skipped = await maybeAutoCompactBeforeTurn({
      db,
      sessionId: sid,
      cfg: { autoCompact: false, maxTokens: 4000 },
      runCompact: async () => {
        ran += 1;
        return { compacted: 2 };
      },
    });
    expect(skipped).toBeUndefined();
    expect(ran).toBe(1);
  }, 15000);
});

describe("Idle MCP schema LRU eviction (keeps 1-hop reloadable)", () => {
  const db = new Database(":memory:");
  applySchema(db);
  upsertMcpServer(db, "docs-id", {
    name: "reactive-agents-docs",
    transport: "streamable-http",
    endpoint: "https://docs.example.test/mcp",
  });
  upsertMcpServer(db, "github-id", {
    name: "github",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  });
  afterAll(() => db.close());

  it("evicts hydrated servers unused for N consecutive turns while sparing recently used and pinned servers", () => {
    const lru = new McpSchemaLruTracker(DEFAULT_IDLE_MCP_EVICT_TURNS);
    const sid = "sess-lru-1";
    lru.touch(sid, "docs-id", 0);
    lru.touch(sid, "github-id", 0);

    // Turn 1: use docs only
    lru.recordTurn(sid, ["reactive-agents-docs/search_docs"], db, ["docs-id", "github-id"]);
    expect(lru.selectIdleEvictions(sid, ["docs-id", "github-id"])).toEqual([]);

    // Turn 2: no MCP tools
    lru.recordTurn(sid, ["file-read"], db, ["docs-id", "github-id"]);
    expect(lru.selectIdleEvictions(sid, ["docs-id", "github-id"])).toEqual([]);

    // Turn 3: github has now been idle for 3 turns (0 -> 3), docs only 2 turns (1 -> 3)
    lru.recordTurn(sid, ["grep"], db, ["docs-id", "github-id"]);
    expect(lru.selectIdleEvictions(sid, ["docs-id", "github-id"])).toEqual(["github-id"]);

    // Pinned (explicitly eagerly mounted) servers are never evicted
    expect(
      lru.selectIdleEvictions(sid, ["docs-id", "github-id"], {
        pinnedServerIds: new Set(["github-id"]),
      }),
    ).toEqual([]);
  }, 15000);

  it("evictIdleMcpServersLive unregisters server tools, disconnects, and re-registers via registerLazyMCPServer for 1-hop reload", async () => {
    const lazyState = new McpLazyTurnState();
    const lru = new McpSchemaLruTracker(2);
    const sid = "sess-lru-live";
    lazyState.load(sid, "docs-id");
    lru.touch(sid, "docs-id", 0);
    const mounted = new Set<string>(["docs-id"]);

    const unregistered: string[] = [];
    const disconnected: string[] = [];
    const reRegistered: string[] = [];

    const mockToolServiceLayer = Layer.succeed(ToolService, {
      listTools: () =>
        Effect.succeed([
          { name: "reactive-agents-docs/search_docs", mcpServer: "reactive-agents-docs", source: "mcp" },
          { name: "reactive-agents-docs/get_doc", mcpServer: "reactive-agents-docs", source: "mcp" },
          { name: "github/list_issues", mcpServer: "github", source: "mcp" },
        ] as never),
      unregisterTool: (name: string) =>
        Effect.sync(() => {
          unregistered.push(name);
        }),
      disconnectMCPServer: (name: string) =>
        Effect.sync(() => {
          disconnected.push(name);
        }),
      registerLazyMCPServer: (cfg: { name: string }) =>
        Effect.sync(() => {
          reRegistered.push(cfg.name);
        }),
    } as never);

    const evicted = await evictIdleMcpServersLive({
      db,
      sessionId: sid,
      serverIds: ["docs-id"],
      lazyState,
      lru,
      mountedServerIds: mounted,
      runOnRuntime: (eff) =>
        Effect.runPromise(eff.pipe(Effect.provide(mockToolServiceLayer)) as Effect.Effect<never, never, never>),
    });

    expect(evicted).toEqual(["reactive-agents-docs"]);
    expect(unregistered).toEqual([
      "reactive-agents-docs/search_docs",
      "reactive-agents-docs/get_doc",
    ]);
    expect(disconnected).toEqual(["reactive-agents-docs"]);
    expect(reRegistered).toEqual(["reactive-agents-docs"]);
    expect(mounted.has("docs-id")).toBe(false);
    expect(lazyState.loadedIds(sid)).toEqual([]);
  }, 15000);
});
