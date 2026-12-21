import { describe, expect, it } from "bun:test";
import {
  resolveLeftSidebarKind,
  resolveRightPaneVisibility,
  routeHasUnifiedRightPane,
  shouldClearBotInspectorContext,
} from "./workbench-route-state.js";

describe("workbench-route-state: Single Right-Pane Invariant & Left-Sidebar Sync", () => {
  it("synchronizes the left sidebar kind across every route transition", () => {
    const transitions: ReadonlyArray<readonly [string, "chat" | "autonomics" | "none"]> = [
      ["/autonomics", "autonomics"],
      ["/autonomics/bot-1", "autonomics"],
      ["/chat", "chat"],
      ["/chat/session-1", "chat"],
      ["/runs", "none"],
      ["/run/abc", "none"],
      ["/evals", "none"],
      ["/lab", "none"],
      ["/settings", "none"],
      ["/", "none"],
      ["/chat", "chat"],
      ["/autonomics", "autonomics"],
    ];
    for (const [pathname, expected] of transitions) {
      expect(resolveLeftSidebarKind(pathname)).toBe(expected);
    }
  });

  it("identifies routes that own the unified right-side Inspector/Bot pane", () => {
    expect(routeHasUnifiedRightPane("/chat")).toBe(true);
    expect(routeHasUnifiedRightPane("/chat", "?session=s1")).toBe(true);
    expect(routeHasUnifiedRightPane("/autonomics", "?agentId=crypto-bot")).toBe(true);
    expect(routeHasUnifiedRightPane("/autonomics", "?agentId=crypto-bot&workerId=w1")).toBe(true);
    expect(routeHasUnifiedRightPane("/autonomics", "")).toBe(false);
    expect(routeHasUnifiedRightPane("/runs")).toBe(false);
    expect(routeHasUnifiedRightPane("/evals")).toBe(false);
    expect(routeHasUnifiedRightPane("/lab")).toBe(false);
    expect(routeHasUnifiedRightPane("/settings")).toBe(false);
  });

  it("never permits more than one right-hand pane across all routes, toggles, and mount races", () => {
    const routes: ReadonlyArray<readonly [string, string]> = [
      ["/autonomics", ""],
      ["/autonomics", "?agentId=crypto-bot"],
      ["/chat", ""],
      ["/chat", "?session=s1"],
      ["/runs", ""],
      ["/evals", ""],
      ["/lab", ""],
      ["/settings", ""],
    ];

    for (const [pathname, search] of routes) {
      for (const inspectorOpen of [false, true]) {
        for (const unifiedHostCount of [0, 1, 2]) {
          const state = resolveRightPaneVisibility({
            pathname,
            search,
            inspectorOpen,
            unifiedHostCount,
          });
          expect(state.visibleCount).toBeLessThanOrEqual(1);
          expect(state.showShellLedger && state.showUnifiedChatInspector).toBe(false);
        }
      }
    }
  });

  it("suppresses the outer shell Ledger drawer on /chat and /autonomics?agentId=... even while ChatTraceDrawerHost is mounting", () => {
    // Switching /autonomics?agentId=crypto-bot -> /chat with inspectorOpen=true while ChatPanel loads (hostCount=0)
    const chatLoading = resolveRightPaneVisibility({
      pathname: "/chat",
      search: "",
      inspectorOpen: true,
      unifiedHostCount: 0,
    });
    expect(chatLoading.showShellLedger).toBe(false);
    expect(chatLoading.visibleCount).toBe(0);

    // Once ChatPanel mounts ChatTraceDrawerHost (hostCount=1), only the unified Inspector renders
    const chatMounted = resolveRightPaneVisibility({
      pathname: "/chat",
      search: "",
      inspectorOpen: true,
      unifiedHostCount: 1,
    });
    expect(chatMounted.showShellLedger).toBe(false);
    expect(chatMounted.showUnifiedChatInspector).toBe(true);
    expect(chatMounted.visibleCount).toBe(1);

    // On /autonomics?agentId=crypto-bot while BotHomeChatTab loads (hostCount=0), outer Ledger is suppressed
    const botLoading = resolveRightPaneVisibility({
      pathname: "/autonomics",
      search: "?agentId=crypto-bot",
      inspectorOpen: true,
      unifiedHostCount: 0,
    });
    expect(botLoading.showShellLedger).toBe(false);
    expect(botLoading.visibleCount).toBe(0);

    // On /runs or /evals (hostCount=0), outer shell Ledger opens cleanly as the sole right pane
    for (const pathname of ["/runs", "/evals", "/lab", "/settings"]) {
      const other = resolveRightPaneVisibility({
        pathname,
        search: "",
        inspectorOpen: true,
        unifiedHostCount: 0,
      });
      expect(other.showShellLedger).toBe(true);
      expect(other.showUnifiedChatInspector).toBe(false);
      expect(other.visibleCount).toBe(1);
    }
  });

  it("clears stale Bot Workspace inspector context when leaving /autonomics?agentId=...", () => {
    expect(shouldClearBotInspectorContext("/autonomics", "?agentId=crypto-bot")).toBe(false);
    expect(shouldClearBotInspectorContext("/autonomics", "")).toBe(true);
    expect(shouldClearBotInspectorContext("/chat", "")).toBe(true);
    expect(shouldClearBotInspectorContext("/runs", "")).toBe(true);
    expect(shouldClearBotInspectorContext("/evals", "")).toBe(true);
  });
});
