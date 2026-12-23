// Run: bun run repo test apps/cortex/ui/src/lib/components/autonomics/AutonomicsSidebarList.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const COMPONENT_DIR = resolve(import.meta.dir);
const COMPONENTS_ROOT = resolve(COMPONENT_DIR, "..");

describe("AutonomicsSidebarList Settings access", () => {
  test("Autonomic row and Settings gear button open Settings while Home Chat stays focused on Home Chat", () => {
    const src = readFileSync(resolve(COMPONENT_DIR, "AutonomicsSidebarList.svelte"), "utf8");

    // Helper opens Settings right pane and navigates to ?agentId=...&tab=settings
    expect(src).toContain('requestedBotRightTab.set("settings")');
    expect(src).toContain("botInboxStore.setInspectorOpen(true)");
    expect(src).toContain("/autonomics?agentId=${encodeURIComponent(botId)}&tab=settings");

    // Autonomic row links to &tab=settings and calls openBotSettings
    expect(src).toContain('data-testid="sidebar-bot-row-{bot.id}"');
    expect(src).toContain('href="/autonomics?agentId={encodeURIComponent(bot.id)}&tab=settings"');
    expect(src).toContain("onclick={(e) => openBotSettings(e, bot.id)}");

    // Discoverable Settings gear button uses Cortex Icon("settings"), aria-label, and use:tooltip (no native title=)
    expect(src).toContain('data-testid="sidebar-bot-settings-{bot.id}"');
    expect(src).toContain('aria-label="Open settings for {bot.name || bot.id}"');
    expect(src).toContain('use:tooltip={"Settings"}');
    expect(src).toContain('<Icon name="settings" size="sm" />');
    expect(src).not.toMatch(/\btitle\s*=/);

    // Home Chat link stays focused on Home Chat (no &tab=settings)
    const homeChatIdx = src.indexOf('data-testid="sidebar-home-chat-{bot.id}"');
    expect(homeChatIdx).toBeGreaterThan(-1);
    const homeChatSlice = src.slice(Math.max(0, homeChatIdx - 160), homeChatIdx + 120);
    expect(homeChatSlice).toContain('href="/autonomics?agentId={encodeURIComponent(bot.id)}"');
    expect(homeChatSlice).not.toContain("tab=settings");
    expect(homeChatSlice).not.toContain("openBotSettings");
  });

  test("BotWorkspace and ChatTraceDrawer preserve requested Settings tab across bot switches", () => {
    const ws = readFileSync(resolve(COMPONENT_DIR, "BotWorkspace.svelte"), "utf8");
    expect(ws).toContain("if (urlRightTab) botInboxStore.setInspectorOpen(true)");

    const drawer = readFileSync(resolve(COMPONENTS_ROOT, "ChatTraceDrawer.svelte"), "utf8");
    expect(drawer).toContain("!$requestedBotRightTab");
    // Bot switch reset runs before applying requestedBotRightTab
    const resetIdx = drawer.indexOf("nextBotId !== lastBotId");
    const applyIdx = drawer.indexOf("const req = $requestedBotRightTab");
    expect(resetIdx).toBeGreaterThan(-1);
    expect(applyIdx).toBeGreaterThan(resetIdx);
  });
});
