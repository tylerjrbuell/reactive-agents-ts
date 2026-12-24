// Run: bun run repo test apps/cortex/server/tests/peer-plain-answer-reply.test.ts
// A peer question answered in plain text (no `peer.reply` call) still reaches the sender, once.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { getPeerMessage } from "../db/peer-message-queries.js";
import { applySchema } from "../db/schema.js";
import type { AnyCortexOp, CortexOpDeps } from "../ops/types.js";
import { createAutonomic, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { installBotWorkerWakeupService, makeBotWorkerWakeupService } from "../services/bot-worker-wakeup.js";
import { makeFleetPeerOps } from "../services/fleet-ops.js";
import {
  deliverPlainAnswerAsPeerReply,
  installPeerTurnRunner,
  peerReplyWaitKey,
} from "../services/peer-message-wakeup.js";
import { installResourceEventEmitter } from "../services/resource-events.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

const gateway: AutonomicsGateway = {
  listProcesses: () => [],
  startProcess: () => {},
  stopProcess: () => {},
  agentRemoved: () => {},
  triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await sleep(5);
}

describe("peer question answered in plain text", () => {
  let db: Database;
  let deps: CortexOpDeps;
  let closeFixture: () => void;
  let wakeupSvc: ReturnType<typeof makeBotWorkerWakeupService>;
  let ops: readonly AnyCortexOp[];
  let turns: Array<{ readonly sessionId: string; readonly message: string }>;
  let alphaSession: string;
  let betaSession: string;

  const run = async (id: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const op = ops.find((o) => o.id === id);
    if (!op) throw new Error(`op ${id} missing`);
    return (await Effect.runPromise(op.run(deps, input))) as Record<string, unknown>;
  };
  const alphaWakes = (): number => turns.filter((t) => t.sessionId === alphaSession).length;
  const sendQuestion = async (): Promise<string> =>
    String(
      (await run("peer.send", { fromBotId: "alpha", toBotId: "beta", kind: "question", message: "Which region?" }))
        .messageId,
    );

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    const fixture = makeTestCortexOpDeps({ db, gateway });
    deps = fixture.deps;
    closeFixture = () => fixture.close();
    wakeupSvc = makeBotWorkerWakeupService({ db });
    installBotWorkerWakeupService(wakeupSvc);
    installResourceEventEmitter(null);
    ops = makeFleetPeerOps();
    for (const id of ["alpha", "beta"]) {
      await createAutonomic(db, gateway, {
        id,
        name: id,
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        toolPosture: "explicit",
      });
    }
    const a = ensureBotHomeSession(db, "alpha");
    const b = ensureBotHomeSession(db, "beta");
    if (!a.ok || !b.ok) throw new Error("no home session");
    alphaSession = a.homeSessionId;
    betaSession = b.homeSessionId;
    turns = [];
  });

  afterEach(() => {
    installPeerTurnRunner(null);
    installBotWorkerWakeupService(null);
    installResourceEventEmitter(null);
    closeFixture();
    db.close();
  });

  /** A scripted turn runner: records the turn, then answers per `answer(sessionId)`. */
  const install = (answer: (sessionId: string) => Promise<unknown>): void =>
    installPeerTurnRunner(async (sessionId, message) => {
      turns.push({ sessionId, message });
      return answer(sessionId);
    });

  it("delivers the final plain answer to the sender and settles the wait", async () => {
    install(async (s) => (s === betaSession ? { reply: "Deploy to eu-west-1." } : { reply: "noted" }));
    const messageId = await sendQuestion();

    expect(getPeerMessage(db, messageId)).toMatchObject({
      status: "replied",
      replyBody: "Deploy to eu-west-1.",
      repliedBy: "beta",
    });
    expect(alphaWakes()).toBe(1);
    expect(turns.find((t) => t.sessionId === alphaSession)?.message).toContain("Deploy to eu-west-1.");
    const wait = await Effect.runPromise(wakeupSvc.waitService.getWaitByDedupKey(peerReplyWaitKey(messageId)));
    expect(wait?.status).toBe("resolved_event");
  });

  it("delivers when the turn outlives the send (detached turn)", async () => {
    install(async (s) => {
      if (s !== betaSession) return { reply: "noted" };
      await sleep(30);
      return { reply: "Slow answer." };
    });
    const messageId = await sendQuestion();
    expect(getPeerMessage(db, messageId)?.status).toBe("awaiting-reply");
    await waitFor(() => getPeerMessage(db, messageId)?.status === "replied");
    expect(getPeerMessage(db, messageId)?.replyBody).toBe("Slow answer.");
    await waitFor(() => alphaWakes() === 1);
    expect(alphaWakes()).toBe(1);
  });

  it("does not double-deliver when the turn called peer.reply and also answered in text", async () => {
    install(async (s) => {
      if (s !== betaSession) return { reply: "noted" };
      const pending = turns[0]?.message.match(/peer_[0-9a-f]{16}/)?.[0];
      await run("peer.reply", { messageId: pending, fromBotId: "beta", message: "Via tool." });
      return { reply: "Via tool, also in text." };
    });
    const messageId = await sendQuestion();
    expect(getPeerMessage(db, messageId)?.replyBody).toBe("Via tool.");
    expect(alphaWakes()).toBe(1);
  });

  it("delivers nothing for an empty answer", async () => {
    install(async () => ({ reply: "   " }));
    const messageId = await sendQuestion();
    expect(getPeerMessage(db, messageId)?.status).toBe("awaiting-reply");
    expect(alphaWakes()).toBe(0);
  });

  it("delivers nothing when the turn errors", async () => {
    install(async (s) => {
      if (s === betaSession) throw new Error("model down");
      return { reply: "noted" };
    });
    const messageId = await sendQuestion();
    expect(getPeerMessage(db, messageId)?.status).toBe("awaiting-reply");
    expect(alphaWakes()).toBe(0);
  });

  it("delivers nothing for an already answered row", async () => {
    install(async () => ({ reply: "first" }));
    const messageId = await sendQuestion();
    expect(alphaWakes()).toBe(1);
    const again = await deliverPlainAnswerAsPeerReply(db, "beta", messageId, { reply: "second" });
    expect(again).toBeNull();
    expect(getPeerMessage(db, messageId)?.replyBody).toBe("first");
    expect(alphaWakes()).toBe(1);
  });

  it("delivers nothing for a status message that awaits no reply", async () => {
    install(async () => ({ reply: "ack" }));
    const sent = await run("peer.send", { fromBotId: "alpha", toBotId: "beta", kind: "status", message: "Done." });
    expect(getPeerMessage(db, String(sent.messageId))?.status).toBe("sent");
    expect(alphaWakes()).toBe(0);
  });

  it("delivers a queued (paused recipient) question's plain answer after the drain turn", async () => {
    const svc = makeBotWorkerWakeupService({
      db,
      runHomeChatTurn: async (sessionId, message) => {
        turns.push({ sessionId, message });
        return { reply: "Queued answer." };
      },
      onPeerWakeTurnEnded: (botId, peerMessageId, result) =>
        deliverPlainAnswerAsPeerReply(db, botId, peerMessageId, result),
    });
    installBotWorkerWakeupService(svc);
    install(async () => ({ reply: "noted" }));
    await updateAutonomic(db, gateway, "beta", { status: "paused" });
    const messageId = await sendQuestion();
    expect(getPeerMessage(db, messageId)?.delivery).toBe("queued");
    await updateAutonomic(db, gateway, "beta", { status: "active" });
    await svc.drainAllQueuedWakes();
    expect(getPeerMessage(db, messageId)).toMatchObject({ status: "replied", replyBody: "Queued answer." });
    expect(alphaWakes()).toBe(1);
  });
});
