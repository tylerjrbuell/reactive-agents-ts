import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const COMPONENT_DIR = resolve(import.meta.dir);

const WORKSPACE_COMPONENTS = [
  "BotWorkspace.svelte",
  "BotWorkspaceHeader.svelte",
  "BotHomeChatTab.svelte",
  "BotTeamTab.svelte",
  "AutonomousRunCard.svelte",
  "AutonomicsSidebarList.svelte",
] as const;

describe("Bot Workspace Slice A structure & invariants", () => {
  it("exposes the 3 Bot Workspace tabs (Home Chat, Team, Config & Triggers) with Home Chat default", () => {
    const header = readFileSync(resolve(COMPONENT_DIR, "BotWorkspaceHeader.svelte"), "utf8");
    expect(header).toContain('"home-chat"');
    expect(header).toContain("Home Chat");
    expect(header).toContain('"team"');
    expect(header).toContain("Team");
    expect(header).toContain('"config"');
    expect(header).toContain("Config & Triggers");

    const ws = readFileSync(resolve(COMPONENT_DIR, "BotWorkspace.svelte"), "utf8");
    expect(ws).toContain("BotHomeChatTab");
    expect(ws).toContain("BotTeamTab");
    expect(ws).toContain("BotSettingsPanel");
  });

  it("enforces Cortex design-system invariants (zero native <select>, zero native title=, unified Inspector)", () => {
    for (const file of WORKSPACE_COMPONENTS) {
      const src = readFileSync(resolve(COMPONENT_DIR, file), "utf8");
      expect(src).not.toMatch(/<select[\s>]/i);
      expect(src).not.toMatch(/\btitle=/);
    }

    const homeTab = readFileSync(resolve(COMPONENT_DIR, "BotHomeChatTab.svelte"), "utf8");
    expect(homeTab).toContain("ChatPanel");
    expect(homeTab).toContain("AutonomousRunCard");
    expect(homeTab).toContain("GateAnswerActions");
    expect(homeTab).toContain("botInboxStore.setInspectorOpen(true)");
  });
});
