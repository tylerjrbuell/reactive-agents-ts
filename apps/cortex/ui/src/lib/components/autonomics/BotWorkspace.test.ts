import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const COMPONENT_DIR = resolve(import.meta.dir);
const COMPONENTS_ROOT = resolve(COMPONENT_DIR, "..");

const WORKSPACE_COMPONENTS = [
  "BotWorkspace.svelte",
  "BotWorkspaceHeader.svelte",
  "BotHomeChatTab.svelte",
  "BotInspectorOverview.svelte",
  "BotRightPaneBody.svelte",
  "BotTeamTab.svelte",
  "AutonomousRunCard.svelte",
  "AutonomicsSidebarList.svelte",
] as const;

describe("Bot Workspace Orca-style 3-pane structure & invariants", () => {
  it("keeps the center pane 100% dedicated to Bot Home Chat with ONE slim header (no center tab bar or duplicate panel toggle)", () => {
    const header = readFileSync(resolve(COMPONENT_DIR, "BotWorkspaceHeader.svelte"), "utf8");
    expect(header).toContain("bot-workspace-header");
    expect(header).not.toContain("bot-workspace-inspector-toggle");
    expect(header).toContain("ChatExportMenu");
    // Center header must NOT contain the old tab bar
    expect(header).not.toContain('role="tablist"');
    expect(header).not.toContain("Config & Triggers");

    const ws = readFileSync(resolve(COMPONENT_DIR, "BotWorkspace.svelte"), "utf8");
    expect(ws).toContain("BotWorkspaceHeader");
    expect(ws).toContain("BotHomeChatTab");
    // No stacked boxed banner wall stealing vertical height above Chat
    expect(ws).not.toContain("ws-notice-wrap");
  });

  it("suppresses the duplicate inner ChatHeader when embedded and removes the Recent autonomous runs shelf from Home Chat center pane", () => {
    const homeTab = readFileSync(resolve(COMPONENT_DIR, "BotHomeChatTab.svelte"), "utf8");
    expect(homeTab).toContain("ChatPanel");
    expect(homeTab).toMatch(/embedded(?:\s*=\s*\{true\})?/);
    expect(homeTab).not.toContain("Recent autonomous runs");
    expect(homeTab).not.toContain("activity-strip");
    expect(homeTab).not.toContain("home-chat-runs");

    const chatPanel = readFileSync(resolve(COMPONENTS_ROOT, "ChatPanel.svelte"), "utf8");
    expect(chatPanel).toContain("embedded?: boolean");
    expect(chatPanel).toContain("{#if !embedded}");
    expect(chatPanel.split("\n").length).toBeLessThanOrEqual(700);
  });

  it("hosts all 5 Bot tabs (Home, Settings, Triggers, Team, Inspector) inside the single unified 3rd right pane", () => {
    const overview = readFileSync(resolve(COMPONENT_DIR, "BotInspectorOverview.svelte"), "utf8");
    expect(overview).toContain("In progress");
    expect(overview).toContain("Waiting");
    expect(overview).toContain("Completed");
    expect(overview).toContain("Reflexes");
    expect(overview).toContain("inspector-add-reflex-btn");
    expect(overview).toContain("overview-show-more-runs");
    expect(overview).toContain("GateAnswerActions");

    const rightBody = readFileSync(resolve(COMPONENT_DIR, "BotRightPaneBody.svelte"), "utf8");
    expect(rightBody).toContain("BotInspectorOverview");
    expect(rightBody).toContain("BotSettingsPanel");
    expect(rightBody).toContain("TriggersPanel");
    expect(rightBody).toContain("BotTeamTab");

    const drawer = readFileSync(resolve(COMPONENTS_ROOT, "ChatTraceDrawer.svelte"), "utf8");
    expect(drawer).toContain("BotRightPaneBody");
    expect(drawer).toContain("botWorkspaceInspectorContext");
    expect(drawer).toContain('"home"');
    expect(drawer).toContain('"settings"');
    expect(drawer).toContain('"triggers"');
    expect(drawer).toContain('"team"');
    expect(drawer).toContain('"inspector"');
    expect(drawer).toContain("Back to Home");
  });

  it("renders dynamic Chat empty-state copy driven by active toolPosture", () => {
    const emptyState = readFileSync(resolve(COMPONENTS_ROOT, "chat/ChatEmptyState.svelte"), "utf8");
    expect(emptyState).toContain("toolPostureEmptyStateCopy");
    expect(emptyState).toContain("toolPosture");
    expect(emptyState).not.toContain("It answers from the model alone until you pick tools below.");
  });

  it("surfaces the compact context utilization meter in BotWorkspaceHeader for Bot Home Chat & Worker chats", () => {
    const header = readFileSync(resolve(COMPONENT_DIR, "BotWorkspaceHeader.svelte"), "utf8");
    expect(header).toContain("ChatContextMeter");
    expect(header).toContain("bot-workspace-context-meter");

    const ws = readFileSync(resolve(COMPONENT_DIR, "BotWorkspace.svelte"), "utf8");
    expect(ws).toContain("contextMeterOf");
    expect(ws).toContain("onOpenContext={handleOpenContext}");
  });

  it("refreshes Home Chat autonomousRuns when an active chat turn finishes so running pills clear", () => {
    const homeChat = readFileSync(resolve(COMPONENT_DIR, "BotHomeChatTab.svelte"), "utf8");
    expect(homeChat).toContain("wasSendingActive");
    expect(homeChat).toContain("loadHomeChat(botId, true)");
  });

  it("enforces Cortex design-system invariants (zero native <select>, zero native title=, unified Inspector)", () => {
    for (const file of WORKSPACE_COMPONENTS) {
      const src = readFileSync(resolve(COMPONENT_DIR, file), "utf8");
      expect(src).not.toMatch(/<select[\s>]/);
      expect(src).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
    }
  });

  it("renders sidebar-bot-unread-{id} with inline-flex to prevent sidebar badge misalignment", () => {
    const sidebar = readFileSync(resolve(COMPONENT_DIR, "AutonomicsSidebarList.svelte"), "utf8");
    expect(sidebar).toMatch(/class="[^"]*\binline-flex\b[^"]*"\s+data-testid="sidebar-bot-unread-\{bot\.id\}"/);
    expect(sidebar).toMatch(/\.daemon-unread\s*\{[^}]*display:\s*inline-flex;/);
  });
});
