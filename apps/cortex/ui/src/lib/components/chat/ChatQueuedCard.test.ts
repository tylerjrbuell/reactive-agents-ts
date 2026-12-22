// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/ChatQueuedCard.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "ChatQueuedCard.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

describe("ChatQueuedCard", () => {
  test("renders nothing when there are no queued messages and no steering chips", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [],
        chips: [],
        sending: true,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toBe("");
  });

  test("renders a queued message card with a Steer button and cancel action while running", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [{ id: "q1", text: "Also check the error logs", steerable: true }],
        chips: [],
        sending: true,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toContain('data-testid="chat-queued-card"');
    expect(html).toContain('data-testid="queued-message-row"');
    expect(html).toContain("Also check the error logs");
    expect(html).toContain('data-testid="queued-steer-btn"');
    expect(html).toContain("Steer");
    expect(html).toContain('data-testid="queued-remove-btn"');
    expect(html).not.toContain('data-testid="queued-send-now-btn"');
  });

  test("hides the Steer button for queued slash commands (runs on next turn only)", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [{ id: "q1", text: "/compact 2", steerable: false }],
        chips: [],
        sending: true,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toContain("/compact 2");
    expect(html).not.toContain('data-testid="queued-steer-btn"');
    expect(html).toContain('data-testid="queued-remove-btn"');
  });

  test("renders Send now instead of Steer when the run is idle (e.g. stopped or errored)", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [{ id: "q1", text: "Retry with verbose output", steerable: true }],
        chips: [],
        sending: false,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toContain('data-testid="queued-send-now-btn"');
    expect(html).toContain("Send now");
    expect(html).not.toContain('data-testid="queued-steer-btn"');
  });

  test("renders multiple queued messages in order with a Clear all action", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [
          { id: "q1", text: "First follow-up", steerable: true },
          { id: "q2", text: "Second follow-up", steerable: true },
        ],
        chips: [],
        sending: true,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toContain("First follow-up");
    expect(html).toContain("Second follow-up");
    expect(html.indexOf("First follow-up")).toBeLessThan(html.indexOf("Second follow-up"));
    expect(html).toContain('data-testid="queued-clear-all-btn"');
    expect(html).toContain("Clear all");
  });

  test("shows queued steering chips and immediately drops applied ones (already shown inline in transcript)", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [],
        chips: [
          { id: "s1", text: "Focus on unit tests", status: "queued" },
          { id: "s2", text: "Skip docs", status: "applied", iteration: 3 },
        ],
        sending: true,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toContain('data-testid="chat-queued-card"');
    expect(html).toContain("Steering running turn");
    expect(html).toContain('data-testid="steering-chip-row"');
    expect(html).toContain("Focus on unit tests");
    expect(html).not.toContain("Skip docs");
    expect(html).not.toContain("Applied at iteration 3");
  });

  test("hides the card cleanly once all steering entries are applied and no queued messages remain", async () => {
    const html = markup(
      await renderComponent(file, {
        queued: [],
        chips: [{ id: "s1", text: "Focus on unit tests", status: "applied", iteration: 2 }],
        sending: true,
        onSteer: () => {},
        onSendNow: () => {},
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(html).toBe("");
  });
});
