// Run: bun run repo test apps/cortex/ui/src/lib/peer-message-turn.test.ts
import { describe, expect, it } from "bun:test";
import { peerBodyIsLong, peerMessageLabel, parsePeerMessageTurn } from "./peer-message-turn.js";
import { parseWorkerWakeTurn } from "./bot-worker-wakeup.js";

function fence(attrs: Record<string, string>, body: string): string {
  const a = Object.entries(attrs)
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
  return `<agent_message ${a}>\n${body}\n</agent_message>`;
}

const QUESTION = fence(
  {
    messageId: "peer_abc",
    senderId: "planner",
    kind: "question",
    origin: "cortex:peer-bot:planner",
    trust: "peer",
    hopCount: "1",
    recipientId: "coder",
    correlationId: "peer_abc",
  },
  "[Peer question from Planner (planner) · reply with peer.reply messageId=peer_abc]\nWhich branch should I use?",
);

describe("parsePeerMessageTurn", () => {
  it("parses a question that awaits a reply", () => {
    const info = parsePeerMessageTurn(QUESTION);
    expect(info).toEqual({
      messageId: "peer_abc",
      correlationId: "peer_abc",
      fromBotId: "planner",
      fromName: "Planner",
      toBotId: "coder",
      kind: "question",
      isReply: false,
      awaitingReply: true,
      body: "Which branch should I use?",
    });
    expect(peerMessageLabel(info!)).toBe("Question from Planner");
  });

  it("parses a reply as a non-awaiting turn tied to the original message", () => {
    const raw = fence(
      {
        messageId: "peer_abc_reply",
        senderId: "coder",
        kind: "handoff",
        origin: "cortex:peer-bot:coder",
        recipientId: "planner",
        correlationId: "peer_abc",
      },
      "[Peer reply from Coder (coder) · re question peer_abc]\nUse main.",
    );
    const info = parsePeerMessageTurn(raw);
    expect(info?.isReply).toBe(true);
    expect(info?.awaitingReply).toBe(false);
    expect(info?.correlationId).toBe("peer_abc");
    expect(info?.body).toBe("Use main.");
    expect(peerMessageLabel(info!)).toBe("Reply from Coder");
  });

  it("parses handoff and status kinds without a reply request", () => {
    const status = fence(
      { messageId: "m1", senderId: "a", kind: "status", origin: "cortex:peer-bot:a" },
      "[Peer status from A (a) · fyi]\nDone.",
    );
    const info = parsePeerMessageTurn(status);
    expect(info?.kind).toBe("status");
    expect(info?.awaitingReply).toBe(false);
    expect(info?.toBotId).toBeNull();

    const handoff = fence(
      { messageId: "peer_h1", senderId: "alpha", kind: "handoff", origin: "cortex:peer-bot:alpha", recipientId: "beta" },
      "[Peer handoff from Alpha Bot (alpha) · messageId=peer_h1]\nDeploy complete.",
    );
    const handoffInfo = parsePeerMessageTurn(handoff);
    expect(handoffInfo).toEqual({
      messageId: "peer_h1",
      correlationId: "peer_h1",
      fromBotId: "alpha",
      fromName: "Alpha Bot",
      toBotId: "beta",
      kind: "handoff",
      isReply: false,
      awaitingReply: false,
      body: "Deploy complete.",
    });
  });

  it("falls back to the sender id when the header is missing", () => {
    const raw = fence({ messageId: "m2", senderId: "solo", kind: "handoff", origin: "cortex:peer-bot:solo" }, "plain body");
    const info = parsePeerMessageTurn(raw);
    expect(info?.fromName).toBe("solo");
    expect(info?.body).toBe("plain body");
  });

  it("ignores ordinary user text, worker wakes and malformed fences", () => {
    expect(parsePeerMessageTurn("hello there")).toBeNull();
    expect(parsePeerMessageTurn("")).toBeNull();
    const worker = fence(
      { messageId: "w1", senderId: "wrk_1", kind: "handoff", origin: "cortex:bot-worker:pr-reviewer" },
      "[Worker report: PR Reviewer (pr-reviewer) · completed]\nLGTM",
    );
    expect(parsePeerMessageTurn(worker)).toBeNull();
    expect(parseWorkerWakeTurn(worker)?.workerId).toBe("wrk_1");
    expect(parsePeerMessageTurn(fence({ origin: "cortex:peer-bot:x" }, "no ids"))).toBeNull();
  });

  it("keeps long and multiline bodies intact and flags them long", () => {
    const longBody = "word ".repeat(200).trim();
    const raw = fence(
      { messageId: "m3", senderId: "a", kind: "question", origin: "cortex:peer-bot:a" },
      `[Peer question from A (a) · reply with peer.reply messageId=m3]\n${longBody}`,
    );
    const info = parsePeerMessageTurn(raw);
    expect(info?.body).toBe(longBody);
    expect(peerBodyIsLong(info!.body)).toBe(true);
    expect(peerBodyIsLong("short")).toBe(false);
    expect(peerBodyIsLong("a\nb\nc\nd\ne\nf")).toBe(true);
  });
});
