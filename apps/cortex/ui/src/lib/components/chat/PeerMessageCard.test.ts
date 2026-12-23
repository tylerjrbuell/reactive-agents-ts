// Run: bun run repo test apps/cortex/ui/src/lib/components/chat/PeerMessageCard.test.ts
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import type { PeerMessageInfo } from "../../peer-message-turn.js";

const card = resolve(import.meta.dir, "PeerMessageCard.svelte");

function info(over: Partial<PeerMessageInfo> = {}): PeerMessageInfo {
  return {
    messageId: "peer_1",
    correlationId: "peer_1",
    fromBotId: "planner",
    fromName: "Planner",
    toBotId: "coder",
    kind: "question",
    isReply: false,
    awaitingReply: true,
    body: "Which branch should I use?",
    ...over,
  };
}

describe("PeerMessageCard", () => {
  it("renders sender, kind, awaiting-reply state and body", async () => {
    const html = await renderComponent(card, { info: info() });
    expect(html).toContain("Question from Planner");
    expect(html).toContain("question");
    expect(html).toContain("Reply requested");
    expect(html).toContain("planner");
    expect(html).toContain("coder");
    expect(html).toContain("Which branch should I use?");
    expect(html).not.toContain("peer-message-toggle");
  });

  it("omits the awaiting badge for a reply and labels it", async () => {
    const html = await renderComponent(card, {
      info: info({ isReply: true, kind: "handoff", awaitingReply: false, fromName: "Coder", fromBotId: "coder", toBotId: "planner" }),
    });
    expect(html).toContain("Reply from Coder");
    expect(html).not.toContain("Reply requested");
  });

  it("is safe with an empty body and no recipient", async () => {
    const html = await renderComponent(card, { info: info({ body: "", toBotId: null, awaitingReply: false, kind: "status" }) });
    expect(html).toContain("Status from Planner");
    expect(html).not.toContain("peer-message-body");
    expect(html).not.toContain("→");
  });

  it("clamps long text behind a Show more toggle and keeps the full text in the DOM", async () => {
    const body = "long ".repeat(300).trim();
    const html = await renderComponent(card, { info: info({ body }) });
    expect(html).toContain("peer-message-toggle");
    expect(html).toContain("Show more");
    expect(html).toContain("clamped");
    expect(html).toContain(body);
  });

  it("escapes markup in the body", async () => {
    const html = await renderComponent(card, { info: info({ body: "<script>alert(1)</script>" }) });
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  it("is wired into ChatUserTurn", () => {
    const src = readFileSync(resolve(import.meta.dir, "ChatUserTurn.svelte"), "utf8");
    expect(src).toContain("parsePeerMessageTurn");
    expect(src).toContain("PeerMessageCard");
  });
});
