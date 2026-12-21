import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { statusBarSummary } from "./status-bar.js";

describe("status-bar & Orca polish invariants", () => {
  test("statusBarSummary formats connected, reconnecting, and disconnected states", () => {
    const ok = statusBarSummary({ wsStatus: "connected", running: 2, model: "claude-sonnet-4", totalTokens: 12_400, costUsd: 0.042 });
    expect(ok.wsTone).toBe("ok");
    expect(ok.wsLabel).toBe("Connected");
    expect(ok.runLabel).toBe("2 running");
    expect(ok.tokenLabel).toBe("12.4k tok");
    expect(ok.costLabel).toBe("$0.04");

    const reconn = statusBarSummary({ wsStatus: "reconnecting", running: 0 });
    expect(reconn.wsTone).toBe("warn");
    expect(reconn.wsLabel).toBe("Reconnecting");
    expect(reconn.runLabel).toBe("Idle");

    const off = statusBarSummary({ wsStatus: "disconnected", running: 0 });
    expect(off.wsTone).toBe("bad");
    expect(off.wsLabel).toBe("Offline");
  });

  test("whisper-quiet composer uses neutral focus styling, Ask anything placeholder, and hides bottom keyboard hint", () => {
    const composer = readFileSync(resolve(import.meta.dir, "components/chat/ChatComposer.svelte"), "utf8");
    expect(composer).toContain("Ask anything, @ or /");
    expect(composer).toContain("{#snippet hint()}");
    expect(composer).toContain("cx-composer:focus-within");
    expect(composer).toContain("var(--cortex-line-strong)");
  });

  test("redundant right-panel toggles are removed from BotWorkspaceHeader and ChatHeader (single TopBar icon remains)", () => {
    const botHeader = readFileSync(resolve(import.meta.dir, "components/autonomics/BotWorkspaceHeader.svelte"), "utf8");
    const chatHeader = readFileSync(resolve(import.meta.dir, "components/chat/ChatHeader.svelte"), "utf8");
    const topBar = readFileSync(resolve(import.meta.dir, "components/TopBar.svelte"), "utf8");

    expect(botHeader).not.toContain("bot-workspace-inspector-toggle");
    expect(chatHeader).not.toContain("chat-inspector-toggle");
    expect(topBar).toContain('icon="panel-right"');
    expect(topBar).toContain('data-tour="inspector-toggle"');
  });

  test("Icon.svelte uses 1.5px stroke-width and ChatPanel stays <= 700 LOC", () => {
    const icon = readFileSync(resolve(import.meta.dir, "components/kit/Icon.svelte"), "utf8");
    expect(icon).toContain("stroke-width: 1.5;");

    const chatPanel = readFileSync(resolve(import.meta.dir, "components/ChatPanel.svelte"), "utf8");
    expect(chatPanel.split("\n").length).toBeLessThanOrEqual(700);
  });
});
