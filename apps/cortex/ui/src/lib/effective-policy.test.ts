// Run: bun run repo test apps/cortex/ui/src/lib/effective-policy.test.ts
import { describe, expect, it } from "bun:test";
import {
  ALL_POLICY_POSTURES,
  ALL_POLICY_SURFACES,
  chatAddedToolCount,
  formatActiveLazyCounts,
  noToolsChatOnlyPatch,
  resolveChatDisplayPosture,
  resolveEffectivePolicyView,
  selectPosturePatch,
} from "./effective-policy.js";
import { toolPostureBadgeText } from "./tool-posture.js";

describe("effective-policy pure UI resolver", () => {
  it("resolves calm Active (Classified) shell with runtime options accessible under Auto chat", () => {
    const view = resolveEffectivePolicyView({
      surface: "chat",
      config: { toolPosture: "auto", terminalTools: false },
      catalogSummary: {
        reachableTools: 155,
        readOnlyTools: 144,
        mutatingTools: 11,
        mcpServers: 8,
        mcpTools: 146,
        mcpServersAvailable: 8,
        mcpToolsCached: 146,
        mcpServersConnected: 0,
        mcpToolsActive: 0,
        skills: 3,
      },
    });
    expect(view.shell.active).toBe(true);
    expect(view.shell.mode).toBe("classified");
    expect(view.shell.label).toBe("Active (Classified)");
    expect(view.shell.tone).toBe("ok");
    expect(view.shell.runtimeOptionsAvailable).toBe(true);
    expect(view.tools.countsLabel).toBe("10 active · 146 lazy");
    expect(view.tools.coreTools).not.toContain("cortex");
    expect(view.disclosure.effective).toBe("auto");
    expect(view.approval.mode).toBe("detach");
  }, 15000);

  it("the quick-bar badge and the policy view count picked tools the same", () => {
    const count = (config: Record<string, unknown>) =>
      resolveEffectivePolicyView({ surface: "chat", config: { toolPosture: "auto", ...config } }).tools.countsLabel;
    for (const [config, label] of [
      [{ tools: ["web-search"], dynamicSubAgents: { enabled: false } }, "9 active"],
      [{ tools: ["web-search", "http-get"] }, "10 active"],
      [{ dynamicSubAgents: { enabled: true }, additionalToolNames: "code-execute" }, "11 active"],
      // A plain chat goes without the Cortex tool; naming it, agent control or a Bot Home Chat brings it.
      [{ tools: ["cortex"] }, "10 active"],
      [{ agentControl: true }, "10 active"],
      [{ isBotHomeChat: true, botRole: "orchestrator" }, "11 active"],
    ] as const) {
      expect(count(config)).toBe(label);
      expect(toolPostureBadgeText("auto", null, 0, chatAddedToolCount(config))).toBe(label);
    }
  }, 15000);

  it("distinguishes Lab desk surface from chat lean-core surface (no inaccurate lean-core copy on desk)", () => {
    const view = resolveEffectivePolicyView({
      surface: "desk",
      config: { toolPosture: "auto", tools: ["web-search", "file-read"], terminalTools: false },
    });
    expect(view.tools.managedByPosture).toBe(false);
    expect(view.tools.activeCount).toBe(2);
    expect(view.tools.lazyCount).toBe(0);
    expect(view.postureSummary).toContain("tool list below");
    expect(view.postureSummary).not.toContain("Lean coding core");
    expect(view.shell.active).toBe(false);
  }, 15000);

  it("resolves headless block mode on bot surface", () => {
    const view = resolveEffectivePolicyView({
      surface: "bot",
      config: { toolPosture: "auto" },
    });
    expect(view.approval.mode).toBe("block");
    expect(view.approval.label).toBe("Headless (block)");
  }, 15000);

  it("fixes ChatQuickBar explicit default drift via resolveChatDisplayPosture", () => {
    expect(resolveChatDisplayPosture({})).toBe("auto");
    expect(resolveChatDisplayPosture({ provider: "ollama", model: "qwen3:8b" })).toBe("auto");
    expect(resolveChatDisplayPosture({ enableTools: false })).toBe("explicit");
    expect(resolveChatDisplayPosture({ tools: ["web-search"] })).toBe("explicit");
    expect(resolveChatDisplayPosture({ toolPosture: "read-only" })).toBe("read-only");
    expect(resolveChatDisplayPosture({}, "edits-only")).toBe("edits-only");
  }, 15000);

  it("formats active vs lazy counts cleanly without reachable jargon", () => {
    expect(formatActiveLazyCounts(7, 148, true)).toBe("7 active · 148 lazy");
    expect(formatActiveLazyCounts(7, 0, true)).toBe("7 active");
    expect(formatActiveLazyCounts(0, 0, false)).toBe("No tools (chat only)");
  }, 15000);

  it("produces clean patches for chat-only and posture switches", () => {
    expect(noToolsChatOnlyPatch()).toEqual({
      toolPosture: "explicit",
      enableTools: false,
      tools: [],
      mcpServerIds: [],
      terminalTools: false,
      additionalToolNames: "",
    });
    expect(selectPosturePatch("auto")).toEqual({ toolPosture: "auto", enableTools: true });
    expect(selectPosturePatch("explicit")).toEqual({ toolPosture: "explicit" });
  }, 15000);

  it("handles all 6 postures x 4 surfaces with non-empty summaries and labels", () => {
    for (const surface of ALL_POLICY_SURFACES) {
      for (const posture of ALL_POLICY_POSTURES) {
        const view = resolveEffectivePolicyView({
          surface,
          config: { toolPosture: posture },
        });
        expect(view.postureLabel.length).toBeGreaterThan(0);
        expect(view.postureSummary.length).toBeGreaterThan(10);
        expect(view.shell.label.length).toBeGreaterThan(0);
        expect(view.approval.label.length).toBeGreaterThan(0);
        expect(view.disclosure.summaryLine).toContain("Disclosure:");
      }
    }
  }, 15000);
});
