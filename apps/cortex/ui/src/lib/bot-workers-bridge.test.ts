import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  findWorkerForSubAgent,
  reconcileWorkerTreeCollapse,
  type BotWorkerRecord,
} from "./bot-workers.js";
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

  it("matches inline subagent cards to persisted BotWorkerRecord by subAgentId, key, or slug", () => {
    const btc = makeWorker();
    const eth = makeWorker({
      id: "wrk_2",
      name: "crypto-research-eth",
      slug: "crypto-research-eth",
      subAgentId: "run-sub-eth",
    });

    expect(findWorkerForSubAgent([btc, eth], { runId: "run-sub-eth", key: "k-other", name: "other" })?.id).toBe("wrk_2");
    expect(findWorkerForSubAgent([btc, eth], { key: "run-sub-btc", name: "other" })?.id).toBe("wrk_1");
    expect(findWorkerForSubAgent([btc, eth], { runId: "unknown", name: "crypto-research-eth" })?.id).toBe("wrk_2");
    expect(findWorkerForSubAgent([btc, eth], { runId: "unknown", name: "nonexistent" })).toBeNull();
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
    expect(cardsSrc).toContain("findWorkerForSubAgent");
    expect(cardsSrc).toContain("botSubAgentNavigator");
    expect(workspaceSrc).toContain("botSubAgentNavigator");
    expect(workspaceSrc).toContain("&workerId=");

    expect(layoutSrc).toContain('"bot-workers": () => void autonomicsStore.refresh()');
  });
});
