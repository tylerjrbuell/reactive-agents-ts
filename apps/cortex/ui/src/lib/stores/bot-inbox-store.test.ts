import { describe, expect, test } from "bun:test";
import { get } from "svelte/store";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BotInboxFilters, BotInboxProjection } from "$lib/bot-inbox.js";
import { createBotInboxStore } from "./bot-inbox-store.js";

function emptyProjection(agent?: string): BotInboxProjection {
  return {
    summary: {
      workItemsTotal: 0,
      needsYouCount: 0,
      pendingGatesCount: 0,
      activeWorkItemsCount: 0,
      recentStimuliCount: 0,
      firedCount: 0,
      suppressedCount: 0,
      agents: agent ? [agent] : [],
      ledgerCount: agent ? 1 : 0,
    },
    workItems: [],
    decisionGates: [],
    stimuli: [],
    warnings: [],
    readOnly: true,
  };
}

describe("bot-inbox-store", () => {
  test("loads normalized filters, handles errors, and ignores stale responses", async () => {
    const calls: BotInboxFilters[] = [];
    let resolveFirst!: (value: { ok: true; data: BotInboxProjection }) => void;
    let resolveSecond!: (value: { ok: true; data: BotInboxProjection }) => void;

    const store = createBotInboxStore(async (filters = {}) => {
      calls.push(filters);
      if (calls.length === 1) {
        return new Promise((r) => {
          resolveFirst = r;
        });
      }
      if (calls.length === 2) {
        return new Promise((r) => {
          resolveSecond = r;
        });
      }
      return { ok: false, error: "Ledger unavailable" };
    });

    const p1 = store.load({ agentId: "slow-agent", status: "" });
    const p2 = store.load({ agentId: "fast-agent" });

    expect(calls[0]).toEqual({ agentId: "slow-agent" });
    expect(calls[1]).toEqual({ agentId: "fast-agent" });

    resolveSecond({ ok: true, data: emptyProjection("fast-agent") });
    await p2;
    resolveFirst({ ok: true, data: emptyProjection("slow-agent") });
    await p1;

    expect(get(store).projection?.summary.agents).toEqual(["fast-agent"]);
    expect(get(store).filters).toEqual({ agentId: "fast-agent" });
    expect(get(store).loaded).toBe(true);
    expect(get(store).loading).toBe(false);

    await store.refresh();
    expect(calls[2]).toEqual({ agentId: "fast-agent" });
    expect(get(store).error).toBe("Ledger unavailable");
  });

  test("ensureLoaded fetches only once and toggleInspector triggers lazy load", async () => {
    let fetchCount = 0;
    const store = createBotInboxStore(async () => {
      fetchCount += 1;
      return { ok: true, data: emptyProjection("bot-1") };
    });

    expect(get(store).inspectorOpen).toBe(false);
    expect(fetchCount).toBe(0);

    store.toggleInspector();
    expect(get(store).inspectorOpen).toBe(true);
    // Allow microtask queue to settle
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCount).toBe(1);

    await store.ensureLoaded();
    expect(fetchCount).toBe(1);

    store.setInspectorOpen(false);
    expect(get(store).inspectorOpen).toBe(false);
  });

  test("Inbox filter bar and app-wide 3-pane workbench wiring stay compliant", () => {
    const uiRoot = resolve(import.meta.dir, "..", "..");
    const filterBar = readFileSync(resolve(uiRoot, "lib/components/bot-inbox/InboxFilterBar.svelte"), "utf8");
    const inboxPage = readFileSync(resolve(uiRoot, "routes/inbox/+page.svelte"), "utf8");
    const layout = readFileSync(resolve(uiRoot, "routes/+layout.svelte"), "utf8");
    const shell = readFileSync(resolve(uiRoot, "lib/components/WorkbenchShell.svelte"), "utf8");
    const chatHeader = readFileSync(resolve(uiRoot, "lib/components/chat/ChatHeader.svelte"), "utf8");
    const chatPage = readFileSync(resolve(uiRoot, "routes/chat/+page.svelte"), "utf8");
    const inspector = readFileSync(resolve(uiRoot, "lib/components/chat/ChatLedgerInspector.svelte"), "utf8");

    expect(filterBar).toContain("flex-wrap: wrap");
    expect(filterBar).toContain("data-testid=\"inbox-filter-bar\"");
    expect(filterBar).toContain("onRefresh");

    expect(inboxPage).toContain("InboxFilterBar");
    expect(inboxPage).toContain("botInboxStore");
    expect(inboxPage).toContain('href="/chat"');
    expect(inboxPage).not.toContain("max-width: 1200px");

    expect(layout).toContain("WorkbenchShell");
    expect(shell).toContain("ChatSessionList");
    expect(shell).toContain("ChatLedgerInspector");
    expect(shell).toContain("min-width: 1200px");
    expect(chatPage).not.toContain("ChatSessionList");
    expect(chatPage).not.toContain("ChatLedgerInspector");
    expect(chatHeader).toContain("chat-inspector-toggle");
    expect(chatHeader).toContain("botInboxStore.toggleInspector()");
    expect(inspector).toContain("sliceInspectorFacts");
    expect(inspector).toContain("botInboxStore");
  });
});
