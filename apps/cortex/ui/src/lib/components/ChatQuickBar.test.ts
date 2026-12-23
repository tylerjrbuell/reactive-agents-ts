// Run: bun run repo test apps/cortex/ui/src/lib/components/ChatQuickBar.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { quickBarChips } from "../chat-quickbar-chips.js";
import { renderComponent } from "./kit/test-render.js";

const quickBarPath = resolve(import.meta.dir, "ChatQuickBar.svelte");
const quickBarSrc = readFileSync(quickBarPath, "utf8");

describe("ChatQuickBar responsive wrapping and truncation (UX #11)", () => {
  it("wraps pills gracefully without horizontal clipping at 1280px–1440px", () => {
    expect(quickBarSrc).toMatch(/\.quick\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect(quickBarSrc).not.toMatch(/\.quick\s*\{[^}]*flex-wrap:\s*nowrap;/s);
    expect(quickBarSrc).not.toMatch(/\.quick\s*\{[^}]*overflow-x:\s*auto;/s);
    expect(quickBarSrc).toMatch(/\.quick\s+:global\(\.quick-chip\)\s*\{[^}]*min-width:\s*0;/s);
    expect(quickBarSrc).toMatch(/\.quick\s+:global\(\.quick-chip\)\s*\{[^}]*max-width:/s);
    expect(quickBarSrc).toMatch(/\.txt\s*\{[^}]*text-overflow:\s*ellipsis;/s);
  });

  it("renders shell-execute, Shell on this machine, workspace pill, and Config together", async () => {
    const cfg = {
      toolPosture: "auto",
      terminalTools: true,
      tools: ["shell-execute", "file-read"],
      workspace: "/home/dev/workspaces/qa-r1-cortex-300",
    };
    const chips = quickBarChips(cfg, {
      provider: "ollama",
      model: "gemma4:e4b",
      modelThinking: true,
      thinkingChoice: "auto",
      strategyLabel: "Reactive",
      pinnedSkillCount: 0,
      documentCount: 0,
    });
    const html = await renderComponent(quickBarPath, {
      queuedSkills: ["qa-skill"],
      chips,
      config: true,
      cfg,
      onRemoveSkill: () => {},
      onPick: () => {},
    });
    expect(html).toContain("shell-execute");
    expect(html).toContain("Shell on this machine");
    expect(html).toContain("qa-r1-cortex-300");
    expect(html).toContain("Config");
  });
});
