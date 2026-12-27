import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComponent } from "./kit/test-render.js";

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

describe("ChatSessionRow testids", () => {
  test("renders data-testid='chat-session-item' and data-session-id on the session button and row wrapper", async () => {
    const noop = () => {};
    const html = await renderComponent(resolve(import.meta.dir, "chat/ChatSessionRow.svelte"), {
      row: {
        sessionId: "sess-42",
        name: "Release check",
        model: "claude-sonnet-4",
        when: "2m ago",
        whenTitle: "2026-12-27 16:00",
      },
      active: true,
      running: false,
      onSelect: noop,
      onEdit: noop,
      onRename: noop,
      onDelete: noop,
    });
    expect(html).toContain('data-testid="chat-session-row"');
    expect(html).toMatch(/data-testid="chat-session-row"[^>]*data-session-id="sess-42"|data-session-id="sess-42"[^>]*data-testid="chat-session-row"/);
    expect(html).toMatch(/<button[^>]*data-testid="chat-session-item"[^>]*data-session-id="sess-42"|<button[^>]*data-session-id="sess-42"[^>]*data-testid="chat-session-item"/);
  });
});
