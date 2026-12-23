/**
 * Durable ask/reply wake loop for peer Bot messages (`peer.send` / `peer.reply`).
 *
 * - `peer.send` that awaits a reply registers one durable wait `peer.reply:<messageId>` in the runtime
 *   `WaitService` (the same store the worker wakeup uses), so the sender's chat turn ends at 0 idle tokens.
 * - `peer.reply` resolves that wait (`deliverEvent`, at most once) and wakes the sender's Home Chat.
 * - Every message that reaches a Bot's Home Chat is fenced through the harness `WakeupBoundary`
 *   (`translateAgentMessageToLLMMessage`), with trust `peer` because Bot ids in an op input are
 *   caller-supplied and carry no verified identity.
 *
 * A Home Chat turn runs only when a turn runner is installed ({@link installPeerTurnRunner}); otherwise the
 * fenced message is appended to the Home Chat as a durable user turn and no model call starts. A paused
 * recipient, or one whose Home Chat is busy, gets the wake in the durable `cortex_queued_wakes` queue
 * (delivery `queued`); the worker-wakeup service dispatches it at the next boundary.
 */
import { Effect } from "effect";
import {
  translateAgentMessageToLLMMessage,
  type AgentMessage,
  type WaitServiceApi,
} from "@reactive-agents/runtime";
import { appendChatTurn, updateSessionLastUsed } from "../db/chat-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import type { PeerMessageDb, PeerMessageDelivery, PeerMessageKind } from "../db/peer-message-queries.js";
import { cortexLog } from "../cortex-log.js";
import { enqueueQueuedWake } from "../db/queued-wake-queries.js";
import { ensureBotHomeSession } from "./bot-home-chat.js";
import { getBotWorkerWakeupService } from "./bot-worker-wakeup.js";
import { isChatBusyRefusal } from "./chat-busy-refusal.js";
import { emitResourceChanged } from "./resource-events.js";

/** Default wait for a peer reply (1 hour). */
export const DEFAULT_PEER_REPLY_TIMEOUT_MS = 60 * 60 * 1000;

/** Durable wait key and id for the reply to `messageId`. */
export function peerReplyWaitKey(messageId: string): string {
  return `peer.reply:${messageId}`;
}

/** Runs one Home Chat turn for a Bot session (wired to the detached chat runner in `server/index.ts`). */
export type PeerTurnRunner = (sessionId: string, message: string) => Promise<unknown>;

let installedTurnRunner: PeerTurnRunner | null = null;

/** Install (or clear with `null`) the process-wide runner that starts a Home Chat turn on a peer wake. */
export function installPeerTurnRunner(runner: PeerTurnRunner | null): void {
  installedTurnRunner = runner;
}

/** The `WaitService` shared with the worker wakeup, or `null` when it is not installed. */
export function getPeerWaitService(): WaitServiceApi | null {
  return getBotWorkerWakeupService()?.waitService ?? null;
}

/** Register the durable `peer.reply:<messageId>` wait for a sender. Fails closed when no wait store is installed. */
export async function registerPeerReplyWait(input: {
  readonly waitService: WaitServiceApi;
  readonly messageId: string;
  readonly senderBotId: string;
  readonly timeoutMs?: number | undefined;
}): Promise<void> {
  await Effect.runPromise(
    input.waitService.registerWait({
      waitId: peerReplyWaitKey(input.messageId),
      dedupKey: peerReplyWaitKey(input.messageId),
      eventName: "peer.reply",
      entityKey: input.senderBotId,
      workItemId: input.messageId,
      timeoutMs: input.timeoutMs ?? DEFAULT_PEER_REPLY_TIMEOUT_MS,
    }),
  );
}

/**
 * Resolve the `peer.reply:<messageId>` wait with the reply. Returns `true` when this call settled it,
 * `false` when it was already settled (expired, cancelled or delivered) or unknown.
 */
export async function deliverPeerReplyEvent(input: {
  readonly waitService: WaitServiceApi;
  readonly messageId: string;
  readonly wakeupId: string;
  readonly repliedBy: string;
  readonly body: string;
}): Promise<boolean> {
  const res = await Effect.runPromise(
    input.waitService
      .deliverEvent({
        dedupKey: peerReplyWaitKey(input.messageId),
        wakeupId: input.wakeupId,
        payload: { messageId: input.messageId, repliedBy: input.repliedBy, body: input.body },
      })
      .pipe(Effect.either),
  );
  return res._tag === "Right" && res.right.delivered;
}

/** Build the fenced `AgentMessage` for one peer message or reply. */
export function peerAgentMessage(input: {
  readonly messageId: string;
  readonly correlationId: string;
  readonly senderBotId: string;
  readonly recipientBotId: string;
  readonly kind: PeerMessageKind;
  readonly header: string;
  readonly body: string;
}): AgentMessage {
  return {
    messageId: input.messageId,
    senderId: input.senderBotId,
    recipientId: input.recipientBotId,
    kind: input.kind,
    hopCount: 1,
    trust: "peer",
    origin: `cortex:peer-bot:${input.senderBotId}`,
    payload: `${input.header}\n${input.body}`,
    correlationId: input.correlationId,
    timestamp: Date.now(),
    metadata: { peerMessageId: input.correlationId },
  };
}

/**
 * Deliver a fenced peer message to a Bot's Home Chat. A paused Bot, or a Cortex with no turn runner
 * installed, gets the message appended as a user turn (durable, no model call). Never throws.
 */
export async function wakeBotHomeChat(
  db: PeerMessageDb,
  botId: string,
  message: AgentMessage,
): Promise<PeerMessageDelivery> {
  const translated = await Effect.runPromise(translateAgentMessageToLLMMessage(message).pipe(Effect.either));
  if (translated._tag === "Left") {
    cortexLog("warn", "peer-message-wakeup", "WakeupBoundary rejected peer message", {
      botId,
      reason: translated.left.reason,
    });
    return "rejected";
  }
  const ensured = ensureBotHomeSession(db, botId);
  if (!ensured.ok) return "none";
  const sessionId = ensured.homeSessionId;
  const content = translated.right.content;
  const paused = getGatewayAgent(db, botId)?.status === "paused";

  const append = (): void => {
    appendChatTurn(db, { sessionId, role: "user", content, tokensUsed: 0 });
    updateSessionLastUsed(db, sessionId);
  };
  // A paused or busy recipient keeps the wake in the durable queue; the next boundary dispatches it.
  const queue = (): void => {
    enqueueQueuedWake(db, {
      wakeId: message.messageId,
      botId,
      source: "peer",
      content,
      meta: { peerMessageId: message.correlationId ?? message.messageId, senderBotId: message.senderId },
      queuedAt: Date.now(),
    });
  };

  const runner = installedTurnRunner;
  let delivery: PeerMessageDelivery;
  if (paused) {
    queue();
    delivery = "queued";
  } else if (runner === null) {
    append();
    delivery = "appended";
  } else {
    const failed = (err: unknown): "queued" | "appended" => {
      if (isChatBusyRefusal(err)) {
        queue();
        getBotWorkerWakeupService()?.requestDrain(botId, { busy: true });
        return "queued";
      }
      cortexLog("warn", "peer-message-wakeup", "home chat wake turn fell back to appendChatTurn", {
        botId,
        sessionId,
        error: String(err),
      });
      append();
      return "appended";
    };
    // The turn is detached on purpose: `peer.send` / `peer.reply` must not wait for a whole chat turn.
    // A busy refusal rejects before the turn starts, so one macrotask tells "refused" from "running".
    let outcome: Promise<{ readonly err?: unknown; readonly failed: boolean }>;
    try {
      outcome = runner(sessionId, content).then(
        () => ({ failed: false }),
        (err: unknown) => ({ failed: true, err }),
      );
    } catch (err) {
      outcome = Promise.resolve({ failed: true, err });
    }
    const early = await Promise.race([outcome, new Promise<"running">((r) => setTimeout(() => r("running"), 0))]);
    if (early === "running") {
      delivery = "woken";
      // The turn ended: anything queued behind it (worker reports, other peers) is next.
      void outcome.then((res) => {
        if (res.failed) failed(res.err);
        else getBotWorkerWakeupService()?.requestDrain(botId);
      });
    } else if (early.failed) {
      delivery = failed(early.err);
    } else {
      delivery = "woken";
      getBotWorkerWakeupService()?.requestDrain(botId);
    }
  }
  emitResourceChanged("chat", "peer-wake", sessionId);
  return delivery;
}
