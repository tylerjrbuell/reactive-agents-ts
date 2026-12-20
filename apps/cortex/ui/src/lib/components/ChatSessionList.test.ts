import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sidebarSrc = readFileSync(resolve(import.meta.dir, "ChatSessionList.svelte"), "utf8");
const chatPageSrc = readFileSync(resolve(import.meta.dir, "../../routes/chat/+page.svelte"), "utf8");

describe("New Chat instant creation & Configure action", () => {
  test("sidebar primary New chat button creates immediately instead of opening the modal", () => {
    expect(sidebarSrc).toContain("freshChatPayload");
    expect(sidebarSrc).toContain("async function createDefault()");
    expect(sidebarSrc).toMatch(/onclick=\{\(\) => void createDefault\(\)\}/);
    expect(sidebarSrc).not.toMatch(/onclick=\{openCreateModal\}>New chat</);
  });

  test("sidebar exposes a secondary Configure action with tooltip that opens the config modal", () => {
    expect(sidebarSrc).toContain('label="Configure new chat"');
    expect(sidebarSrc).toContain('tip="New chat with custom config"');
    expect(sidebarSrc).toContain("onclick={openCreateModal}");
    expect(sidebarSrc).toContain('data-testid="new-chat-btn"');
    expect(sidebarSrc).toContain('data-testid="configure-new-chat-btn"');
  });

  test("/chat empty state offers instant New chat and Configure action", () => {
    expect(chatPageSrc).toContain('data-testid="empty-new-chat-btn"');
    expect(chatPageSrc).toContain("onclick={() => void startFreshChat()}");
    expect(chatPageSrc).toContain("cortex:open-new-chat-config");
  });

  test("sidebar and /chat page avoid native <select> and native HTML title=", () => {
    expect(sidebarSrc).not.toMatch(/<select[\s>]/);
    expect(sidebarSrc).not.toMatch(/\stitle=/);
    expect(chatPageSrc).not.toMatch(/<select[\s>]/);
    expect(chatPageSrc).not.toMatch(/<(?:button|a|div|span|input|aside|header|section)\b[^>]*\stitle=/);
  });
});
