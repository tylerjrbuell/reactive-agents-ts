import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  reconcileWorkerTreeCollapse,
  type BotWorkerRecord,
} from "./bot-workers.js";
import { floatingRunningSummary } from "./floating-running-pill.js";
import type { ChatSubAgent } from "./sub-agent-view.js";
import { createResourceSyncHandler, parseResourceChangedMessage } from "./resource-sync.js";

function makeWorker(overrides: Partial<BotWorkerRecord> = {}): BotWorkerRecord {
  return {
    id: "wrk_1",
    parentBotId: "crypto-bot",
    name: "crypto-research-btc",
    slug: "crypto-research-btc",
    sessionId: "sess_btc",
    status: "running",
    provider: "ollama",
    model: "mimo-v2.6:latest",
    toolPosture: "auto",
    costUsd: 0,
    createdAt: 1000,
    lastActiveAt: 1000,
    subAgentId: "run-sub-btc",
    parentRunId: "run-parent-1",
    ...overrides,
  };
}

describe("Runtime subagent worker UI bridge & sidebar auto-expand", () => {
  it("parses and dispatches cortex.resource.changed for resource: bot-workers", () => {
    const parsed = parseResourceChangedMessage({
      type: "cortex.resource.changed",
      payload: { resource: "bot-workers", action: "spawn", id: "crypto-bot", ts: 12345 },
    });
    expect(parsed).toEqual({
      resource: "bot-workers",
      action: "spawn",
      id: "crypto-bot",
      ts: 12345,
    });

    let refreshed = 0;
    const sync = createResourceSyncHandler({
      debounceMs: 0,
      handlers: { "bot-workers": () => { refreshed += 1; } },
    });
    expect(
      sync.handle({
        type: "cortex.resource.changed",
        payload: { resource: "bot-workers", action: "complete", id: "crypto-bot", ts: 12346 },
      }),
    ).toBe(true);
    expect(refreshed).toBe(1);
    sync.dispose();
  });

  it("matches subagent rows to persisted BotWorkerRecord strictly by canonical subAgentId, workerId, or sessionId", () => {
    const btc = makeWorker({ id: "wrk_1", sessionId: "sess_btc", subAgentId: "run-sub-btc" });
    const eth = makeWorker({
      id: "wrk_2",
      name: "crypto-research-eth",
      slug: "crypto-research-eth",
      sessionId: "sess_eth",
      subAgentId: "run-sub-eth",
    });
    const makeSa = (key: string, name: string): ChatSubAgent => ({
      key,
      name,
      depth: 1,
      status: "running",
      startedAt: 1000,
      turn: {
        id: 1,
        role: "assistant",
        content: "",
        tokensUsed: 0,
        ts: 1000,
        toolCalls: [{ id: "tc-1", name: "web-search", status: "running", iteration: 1 }],
      } as ChatSubAgent["turn"],
    });

    // Matches by subAgentId, workerId, and sessionId -> deduplicated into the 2 worker rows (no extra standalone rows)
    const matched = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers: [btc, eth],
      subAgents: [makeSa("run-sub-eth", "other"), makeSa("sess_btc", "other")],
      now: 2000,
    });
    expect(matched.agentRows).toHaveLength(2);
    expect(matched.agentRows.every((r) => r.kind === "worker")).toBe(true);
    expect(matched.agentRows.every((r) => r.summary === "Running web-search")).toBe(true);

    // Matching by worker.id directly also deduplicates into the worker row
    const matchedById = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers: [btc],
      subAgents: [makeSa("wrk_1", "unrelated-name")],
      now: 2000,
    });
    expect(matchedById.agentRows).toHaveLength(1);
    expect(matchedById.agentRows[0]?.kind).toBe("worker");

    // Non-matching key with same name does NOT fuzzy-match by slug/name
    const unmatched = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers: [eth],
      subAgents: [makeSa("unknown-key", "crypto-research-eth")],
      now: 2000,
    });
    expect(unmatched.agentRows).toHaveLength(2);
    expect(unmatched.agentRows.some((r) => r.kind === "subagent")).toBe(true);
  });

  it("auto-expands a collapsed bot when a new worker spawns while preserving explicit user collapse", () => {
    const btc = makeWorker({ id: "wrk_1", status: "completed" });
    const eth = makeWorker({ id: "wrk_2", name: "crypto-research-eth", slug: "crypto-research-eth", status: "running" });

    // User collapsed crypto-bot after seeing wrk_1 -> stays collapsed when no new workers arrive
    const steady = reconcileWorkerTreeCollapse({
      collapsedByBot: { "crypto-bot": true },
      seenWorkerIdsByBot: { "crypto-bot": ["wrk_1"] },
      bots: [{ id: "crypto-bot", workers: [btc] }],
    });
    expect(steady.collapsedByBot["crypto-bot"]).toBe(true);

    // New subagent wrk_2 spawns -> auto-expands crypto-bot!
    const expanded = reconcileWorkerTreeCollapse({
      collapsedByBot: { "crypto-bot": true },
      seenWorkerIdsByBot: { "crypto-bot": ["wrk_1"] },
      bots: [{ id: "crypto-bot", workers: [btc, eth] }],
    });
    expect(expanded.changed).toBe(true);
    expect(expanded.collapsedByBot["crypto-bot"]).toBe(false);
    expect(expanded.seenWorkerIdsByBot["crypto-bot"]).toEqual(["wrk_1", "wrk_2"]);
  });

  it("wires sidebar auto-expand, pulsing status dot, bot-workers WS sync, and inline card drill-in navigation", () => {
    const uiRoot = resolve(import.meta.dir, "..");
    const sidebarSrc = readFileSync(resolve(uiRoot, "lib/components/autonomics/AutonomicsSidebarList.svelte"), "utf8");
    const cardsSrc = readFileSync(resolve(uiRoot, "lib/components/ChatSubAgentCards.svelte"), "utf8");
    const layoutSrc = readFileSync(resolve(uiRoot, "routes/+layout.svelte"), "utf8");

    expect(sidebarSrc).toContain("reconcileWorkerTreeCollapse");
    expect(sidebarSrc).toContain("worker-pulse");
    expect(sidebarSrc).toContain("sidebar-worker-live-badge-");
    expect(sidebarSrc).toContain("prefers-reduced-motion: reduce");

    const workspaceSrc = readFileSync(resolve(uiRoot, "lib/components/autonomics/BotWorkspace.svelte"), "utf8");
    expect(cardsSrc).toContain("matchCanonicalWorker");
    expect(cardsSrc).toContain("botSubAgentNavigator");
    expect(workspaceSrc).toContain("botSubAgentNavigator");
    expect(workspaceSrc).toContain("&workerId=");

    expect(layoutSrc).toContain('"bot-workers": () => void autonomicsStore.refresh()');
  });
});
