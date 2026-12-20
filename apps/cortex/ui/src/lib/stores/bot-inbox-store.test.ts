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

    const kitFilterBar = readFileSync(resolve(uiRoot, "lib/components/kit/FilterBar.svelte"), "utf8");
    expect(kitFilterBar).toContain("flex-wrap: wrap");
    expect(kitFilterBar).toContain("data-testid={dataTestId}");
    expect(filterBar).toContain("FilterBar");
    expect(filterBar).toContain('dataTestId="inbox-filter-bar"');
    expect(filterBar).toContain("onRefresh");

    expect(inboxPage).toContain("InboxFilterBar");
    expect(inboxPage).toContain("botInboxStore");
    expect(inboxPage).toContain('href="/chat"');
    expect(inboxPage).not.toContain("max-width: 1200px");

    expect(layout).toContain("WorkbenchShell");
    expect(shell).toContain("ChatSessionList");
    expect(shell).toContain("ChatLedgerInspector");
    expect(shell).toContain("min-width: 1280px");
    expect(chatPage).not.toContain("ChatSessionList");
    expect(chatPage).not.toContain("ChatLedgerInspector");
    expect(chatHeader).toContain("chat-inspector-toggle");
    expect(chatHeader).toContain("botInboxStore.toggleInspector()");
    expect(inspector).toContain("sliceInspectorFacts");
    expect(inspector).toContain("botInboxStore");
    expect(inspector).toContain("onInboxRoute");
    expect(inspector).toContain("overflow-wrap: anywhere");

    // TriggerInspectorSection must render outside the empty-state guard so Simulate stays accessible.
    const emptyIdx = inspector.indexOf("No ledger facts yet");
    const triggerIdx = inspector.indexOf("<TriggerInspectorSection");
    const elseCloseIdx = inspector.lastIndexOf("{/if}", triggerIdx);
    expect(emptyIdx).toBeGreaterThan(-1);
    expect(triggerIdx).toBeGreaterThan(elseCloseIdx);

    const runsTable = readFileSync(resolve(uiRoot, "lib/components/runs/RunsTable.svelte"), "utf8");
    expect(runsTable).toContain("overflow-x: auto");
  });

  test("answerGate refreshes on success, surfaces 409 conflict, and clears errors", async () => {
    let fetchCount = 0;
    const store = createBotInboxStore(
      async () => {
        fetchCount += 1;
        return { ok: true, data: emptyProjection("bot-1") };
      },
      false,
      async (gateId, input) => {
        if (gateId === "gate-ok") {
          return {
            ok: true,
            data: {
              gate: {
                gateId,
                workItemId: "wi-1",
                kind: "approval",
                prompt: "Deploy?",
                status: "answered",
                decision: input.decision,
                createdAt: 100,
                decidedAt: 200,
              },
              idempotent: false,
              workItemVersion: 2,
            },
          };
        }
        if (gateId === "gate-conflict") {
          return {
            ok: false,
            status: 409,
            conflict: true,
            code: "version-conflict",
            error: "Gate changed (expected version 1, actual 2).",
          };
        }
        return {
          ok: false,
          status: 500,
          conflict: false,
          error: "Server error",
        };
      },
    );

    const okRes = await store.answerGate("gate-ok", { decision: "approved", expectedVersion: 1 });
    expect(okRes.ok).toBe(true);
    expect(fetchCount).toBe(1);
    expect(get(store).gateBusyById["gate-ok"]).toBeUndefined();
    expect(get(store).gateErrorById["gate-ok"]).toBeUndefined();

    const conflictRes = await store.answerGate("gate-conflict", { decision: "denied", expectedVersion: 1 });
    expect(conflictRes.ok).toBe(false);
    expect(get(store).gateBusyById["gate-conflict"]).toBeUndefined();
    expect(get(store).gateErrorById["gate-conflict"]).toEqual({
      message: "Gate changed (expected version 1, actual 2).",
      conflict: true,
    });
    expect(fetchCount).toBe(1);

    store.clearGateError("gate-conflict");
    expect(get(store).gateErrorById["gate-conflict"]).toBeUndefined();

    const errRes = await store.answerGate("gate-err", { answer: "yes" });
    expect(errRes.ok).toBe(false);
    expect(get(store).gateErrorById["gate-err"]).toEqual({
      message: "Server error",
      conflict: false,
    });
  });

  test("GateAnswerActions is wired into both ChatLedgerInspector and DecisionGatesPanel with use:tooltip and no title=", () => {
    const uiRoot = resolve(import.meta.dir, "..", "..");
    const gateActions = readFileSync(resolve(uiRoot, "lib/components/bot-inbox/GateAnswerActions.svelte"), "utf8");
    const gatesPanel = readFileSync(resolve(uiRoot, "lib/components/bot-inbox/DecisionGatesPanel.svelte"), "utf8");
    const inspector = readFileSync(resolve(uiRoot, "lib/components/chat/ChatLedgerInspector.svelte"), "utf8");

    expect(gateActions).toContain("use:tooltip=");
    expect(gateActions).not.toContain("title=");
    expect(gateActions).toContain("Approve");
    expect(gateActions).toContain("Deny");
    expect(gateActions).toContain("Answer");
    expect(gateActions).toContain("Refresh");

    expect(gatesPanel).toContain("GateAnswerActions");
    expect(inspector).toContain("GateAnswerActions");
    expect(inspector).toContain("slices.pendingWaits");

    const autonomicsPage = readFileSync(resolve(uiRoot, "routes/autonomics/+page.svelte"), "utf8");
    const autonomicsSidebar = readFileSync(
      resolve(uiRoot, "lib/components/autonomics/AutonomicsSidebarList.svelte"),
      "utf8",
    );
    expect(autonomicsPage).toContain("GateAnswerActions");
    expect(autonomicsPage).toContain("autonomics-waits-section");
    expect(autonomicsPage).not.toMatch(/<(?:a|button|div|span|li|p|input|section|h[1-6])[^>]*\stitle=/);
    expect(autonomicsSidebar).toContain("pendingWaitCount");
    expect(autonomicsSidebar).not.toMatch(/<(?:a|button|div|span|li|p|input|aside|h[1-6])[^>]*\stitle=/);
  });
});
