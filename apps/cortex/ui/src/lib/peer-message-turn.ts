/**
 * Pure UI helpers for bot-to-bot peer messages in a Bot's Home Chat.
 *
 * `peer.send` / `peer.reply` (server `peer-message-wakeup.ts`) deliver a
 * `WakeupBoundary`-fenced user turn with origin `cortex:peer-bot:<senderId>` and a
 * header line such as `[Peer question from Name (bot-id) · reply with peer.reply messageId=peer_x]`
 * or `[Peer reply from Name (bot-id) · re question peer_x]`. `parsePeerMessageTurn` turns that
 * text into card metadata so `ChatUserTurn.svelte` can render a compact `PeerMessageCard`.
 */
import { parseAgentMessageFence } from "./agent-message-envelope.js";

/** Peer message kinds accepted by `peer.send`. */
export type PeerMessageKind = "question" | "handoff" | "status";

/** Parsed metadata for one peer message or reply turn. */
export interface PeerMessageInfo {
  /** Id of the message (for a reply: the wake id). */
  readonly messageId: string;
  /** Id of the original `peer.send` message this turn belongs to. */
  readonly correlationId: string;
  readonly fromBotId: string;
  readonly fromName: string;
  readonly toBotId: string | null;
  readonly kind: PeerMessageKind;
  /** True when this turn is the answer to an earlier question (`peer.reply`). */
  readonly isReply: boolean;
  /** True when the sender asked for a reply and none has been given in this turn. */
  readonly awaitingReply: boolean;
  readonly body: string;
}

const ORIGIN_PREFIX = "cortex:peer-bot:";
const HEADER_RE = /^\[Peer (question|handoff|status|reply) from\s+(.+?)\s+\(([^)]+)\)\s+·\s+([^\]]*)\]\s*(?:\n|$)/;

function asKind(raw: string | undefined): PeerMessageKind {
  return raw === "question" || raw === "status" ? raw : "handoff";
}

/**
 * Parse a fenced peer-bot turn. Returns `null` for ordinary user messages and for
 * worker wake turns (origin `cortex:bot-worker:`).
 */
export function parsePeerMessageTurn(content: string): PeerMessageInfo | null {
  const fence = parseAgentMessageFence(content);
  if (!fence) return null;
  const { attrs, body } = fence;
  const origin = attrs.origin ?? "";
  if (!origin.startsWith(ORIGIN_PREFIX)) return null;

  const messageId = attrs.messageId?.trim() ?? "";
  const fromBotId = (attrs.senderId?.trim() || origin.slice(ORIGIN_PREFIX.length).trim());
  if (!messageId || !fromBotId) return null;

  const header = HEADER_RE.exec(body);
  const headerKind = header?.[1];
  const isReply = headerKind === "reply";
  const kind = isReply ? "handoff" : asKind(headerKind ?? attrs.kind);
  const tail = header?.[4] ?? "";
  return {
    messageId,
    correlationId: attrs.correlationId?.trim() || messageId,
    fromBotId,
    fromName: header?.[2]?.trim() || fromBotId,
    toBotId: attrs.recipientId?.trim() || null,
    kind,
    isReply,
    awaitingReply: !isReply && tail.includes("reply with peer.reply"),
    body: (header ? body.slice(header[0].length) : body).trim(),
  };
}

/** Short label for the card heading, e.g. `Question from Planner` or `Reply from Planner`. */
export function peerMessageLabel(info: PeerMessageInfo): string {
  const noun = info.isReply ? "Reply" : info.kind === "question" ? "Question" : info.kind === "status" ? "Status" : "Handoff";
  return `${noun} from ${info.fromName}`;
}

/** Whether a body is long enough that the card clamps it behind a Show more toggle. */
export function peerBodyIsLong(body: string, maxChars = 280): boolean {
  return body.length > maxChars || body.split("\n").length > 5;
}
