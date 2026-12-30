// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/AgentMessageCard.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { parseAgentMessageEnvelope } from "../../agent-message-envelope.js";

const card = resolve(import.meta.dir, "AgentMessageCard.svelte");

const fence = (attrs: string, body: string): string => `<agent_message ${attrs}>\n${body}\n</agent_message>`;
const REFLEX = fence(
  'messageId="reflex_fire_1" senderId="reflex" kind="status" origin="cortex:reflex:check" trust="system" hopCount="0" correlationId="c1"',
  '[Reflex "Check" · failed]\nrunId: run_abc123\nSomething **broke**.',
);

async function render(text: string): Promise<string> {
  return renderComponent(card, { envelope: parseAgentMessageEnvelope(text)! });
}

describe("AgentMessageCard", () => {
  it("renders label, ONE status pill, inspect-run and markdown body with zero raw envelope XML", async () => {
    const html = await render(REFLEX);
    expect(html).toContain('data-testid="agent-message-card"');
    expect(html).toContain('Reflex "Check"');
    expect(html).toContain("Failed");
    expect(html.match(/data-testid="agent-message-status"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="agent-message-inspect-run"');
    expect(html).toContain('data-run-id="run_abc123"');
    expect(html).toContain("Something");
    expect(html).not.toContain("&lt;agent_message");
    expect(html).not.toContain("<agent_message");
    expect(html).not.toContain("messageId=");
  });

  it("omits Inspect run when no run is named and collapses metadata until opened", async () => {
    const html = await render(fence('messageId="m1" origin="cortex:peer-bot:a" senderId="a" kind="question"', "[Peer question from A (a) · reply with peer.reply messageId=m1]\nBranch?"));
    expect(html).not.toContain("agent-message-inspect-run");
    expect(html).toContain("From A");
    expect(html).toContain("Question");
    expect(html).toContain('data-testid="agent-message-meta-toggle"');
    expect(html).not.toContain('data-testid="agent-message-meta"');
  });

  it("is wired into ChatUserTurn and ChatAssistantTurn and suppresses TurnReceiptPill/AnswerFlag on reportEnvelope", () => {
    for (const f of ["ChatUserTurn.svelte", "ChatAssistantTurn.svelte"]) {
      const src = readFileSync(resolve(import.meta.dir, f), "utf8");
      expect(src).toContain("AgentMessageCard");
      expect(src).toContain("parseAgentMessageEnvelope");
    }
    const assistantSrc = readFileSync(resolve(import.meta.dir, "ChatAssistantTurn.svelte"), "utf8");
    expect(assistantSrc).toMatch(/\{#if\s+!turn\.streaming\s*&&\s*!reportEnvelope\}/);
  });
});
