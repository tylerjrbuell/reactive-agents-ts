// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/ChatInlineCards.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { ChatTurn } from "../../stores/chat-types.js";

const file = join(import.meta.dir, "ChatInlineCards.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "").trim();

function makeTurn(overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    id: 42,
    role: "assistant",
    content: "All set.",
    tokensUsed: 15,
    ts: 1_700_000_000_000,
    ...overrides,
  };
}

describe("ChatInlineCards", () => {
  test("renders nothing for ordinary turns without proposals or connector offers", async () => {
    const html = markup(await renderComponent(file, { turn: makeTurn() }));
    expect(html).toBe("");
  });

  test("renders both AutonomicCreateCard and ConnectorOfferCard when present on a turn", async () => {
    const turn = makeTurn({
      content: [
        "Here is the bot proposal:",
        "```autonomic-proposal",
        JSON.stringify({
          id: "weekly-digest",
          name: "Weekly Digest",
          description: "Compiles weekly engineering highlights.",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          toolPosture: "read-only",
          triggerMode: "schedule",
          schedule: "0 9 * * 1",
        }),
        "```",
      ].join("\n"),
      toolCalls: [
        {
          id: "tc-1",
          name: "load_mcp_server",
          status: "done",
          args: { server: "notion" },
          result: JSON.stringify({
            loaded: false,
            offer: true,
            serverId: "srv-notion",
            name: "notion",
            transport: "streamable-http",
            status: "disabled",
            toolCount: 8,
          }),
        },
      ],
    });
    const html = markup(await renderComponent(file, { turn }));
    expect(html).toContain('data-testid="chat-inline-cards"');
    expect(html).toContain('data-testid="autonomic-create-card"');
    expect(html).toContain("Weekly Digest");
    expect(html).toContain('data-testid="connector-offer-card"');
    expect(html).toContain("notion");
    expect(html).toContain("8 cached tools");
  });
});
