// Run: bun run repo test apps/cortex/server/services/fleet-ops.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { deriveRunAssessment } from "@reactive-agents/core";
import type { FleetLegExecutor } from "@reactive-agents/runtime";
import { getChatTurns } from "../db/chat-queries.js";
import { getPeerMessage, listPeerMessages } from "../db/peer-message-queries.js";
import { applySchema } from "../db/schema.js";
import { CortexOpError, type AnyCortexOp, type CortexOpDeps } from "../ops/types.js";
import { makeTestCortexOpDeps } from "../tests/helpers/cortex-op-deps.js";
import { createAutonomic, type AutonomicsGateway } from "./autonomics.js";
import { ensureBotHomeSession } from "./bot-home-chat.js";
import { findCallerBotIdForSession } from "./bot-worker-lookup.js";
import { spawnBotWorker } from "./bot-workers.js";
import {
  installBotWorkerWakeupService,
  makeBotWorkerWakeupService,
  type BotWorkerWakeupService,
} from "./bot-worker-wakeup.js";
import { makeFleetPeerOps } from "./fleet-ops.js";
import { resolveLegPosture } from "./fleet-peer-executor.js";
import type { ToolPosture } from "./tool-posture.js";
import { updateBotTeam } from "./fleet-team.js";
import { installPeerTurnRunner, peerReplyWaitKey } from "./peer-message-wakeup.js";
import { installResourceEventEmitter } from "./resource-events.js";

const gateway: AutonomicsGateway = {
  listProcesses: () => [],
  startProcess: () => {},
  stopProcess: () => {},
  agentRemoved: () => {},
  triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
};

function opById(ops: readonly AnyCortexOp[], id: string): AnyCortexOp {
  const op = ops.find((o) => o.id === id);
  if (!op) throw new Error(`op ${id} not registered`);
  return op;
}

async function run(
  ops: readonly AnyCortexOp[],
  id: string,
  deps: CortexOpDeps,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return (await Effect.runPromise(opById(ops, id).run(deps, input))) as Record<string, unknown>;
}

async function runError(
  ops: readonly AnyCortexOp[],
  id: string,
  deps: CortexOpDeps,
  input: Record<string, unknown>,
): Promise<CortexOpError> {
  const res = await Effect.runPromise(opById(ops, id).run(deps, input).pipe(Effect.flip));
  return res;
}

describe("fleet peer ops (peer.send / peer.reply / team.delegate)", () => {
  let db: Database;
  let deps: CortexOpDeps;
  let closeFixture: () => void;
  let wakeupSvc: BotWorkerWakeupService;
  let turns: Array<{ readonly sessionId: string; readonly message: string }>;
  let ops: readonly AnyCortexOp[];

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    const fixture = makeTestCortexOpDeps({ db, gateway });
    deps = fixture.deps;
    closeFixture = () => {
      fixture.close();
    };
    wakeupSvc = makeBotWorkerWakeupService({ db });
    installBotWorkerWakeupService(wakeupSvc);
    turns = [];
    installPeerTurnRunner(async (sessionId, message) => {
      turns.push({ sessionId, message });
    });
    installResourceEventEmitter(null);
    ops = makeFleetPeerOps();
    for (const id of ["alpha", "beta"]) {
      await createAutonomic(db, gateway, {
        id,
        name: id === "alpha" ? "Alpha Bot" : "Beta Bot",
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        toolPosture: "explicit",
      });
    }
  });

  afterEach(() => {
    installPeerTurnRunner(null);
    installBotWorkerWakeupService(null);
    installResourceEventEmitter(null);
    closeFixture();
    db.close();
  });

  function homeSession(botId: string): string {
    const ensured = ensureBotHomeSession(db, botId);
    if (!ensured.ok) throw new Error("no home session");
    return ensured.homeSessionId;
  }

  it("peer.send -> peer.reply: durable wait, recipient wake, sender wake, audit row", async () => {
    const sent = await run(ops, "peer.send", deps, {
      fromBotId: "alpha",
      toBotId: "beta",
      kind: "question",
      message: "Which region should the deploy target?",
    });
    const messageId = String(sent.messageId);
    expect(sent.awaitsReply).toBe(true);
    expect(sent.waitId).toBe(`peer.reply:${messageId}`);
    expect(sent.delivery).toBe("woken");

    // Durable wait registered for the sender, still pending.
    const wait = await Effect.runPromise(wakeupSvc.waitService.getWaitByDedupKey(peerReplyWaitKey(messageId)));
    expect(wait?.status).toBe("pending");
    expect(wait?.entityKey).toBe("alpha");

    // Recipient Home Chat woken through the WakeupBoundary fence, trust peer.
    expect(turns.length).toBe(1);
    expect(turns[0]?.sessionId).toBe(homeSession("beta"));
    expect(turns[0]?.message).toContain("<agent_message ");
    expect(turns[0]?.message).toContain('trust="peer"');
    expect(turns[0]?.message).toContain("Which region should the deploy target?");

    expect(getPeerMessage(db, messageId)?.status).toBe("awaiting-reply");

    const replied = await run(ops, "peer.reply", deps, {
      messageId,
      fromBotId: "beta",
      message: "Deploy to eu-west-1.",
    });
    expect(replied.waitResolved).toBe(true);
    expect(replied.delivery).toBe("woken");

    // Wait settled, sender woken with the reply.
    const settled = await Effect.runPromise(wakeupSvc.waitService.getWaitByDedupKey(peerReplyWaitKey(messageId)));
    expect(settled?.status).toBe("resolved_event");
    expect(turns.length).toBe(2);
    expect(turns[1]?.sessionId).toBe(homeSession("alpha"));
    expect(turns[1]?.message).toContain("Deploy to eu-west-1.");

    // Audit row carries both halves.
    const row = getPeerMessage(db, messageId);
    expect(row).toMatchObject({
      kind: "question",
      senderBotId: "alpha",
      recipientBotId: "beta",
      body: "Which region should the deploy target?",
      status: "replied",
      replyBody: "Deploy to eu-west-1.",
      repliedBy: "beta",
      delivery: "woken",
    });
    expect(row?.repliedAt).not.toBeNull();
    expect(listPeerMessages(db, "alpha").length).toBe(1);
    expect(listPeerMessages(db, "beta").length).toBe(1);
  });

  it("peer.send with kind=handoff (awaitReply=false) omits 'reply with peer.reply' from header (GH #654)", async () => {
    const sent = await run(ops, "peer.send", deps, {
      fromBotId: "alpha",
      toBotId: "beta",
      kind: "handoff",
      message: "Deploy complete, handoff to Beta.",
      awaitReply: false,
    });
    const messageId = String(sent.messageId);
    expect(sent.awaitsReply).toBe(false);
    expect(turns.length).toBe(1);
    const delivered = turns[0]?.message ?? "";
    expect(delivered).toContain(`[Peer handoff from Alpha Bot (alpha) · messageId=${messageId}]`);
    expect(delivered).not.toContain("reply with peer.reply");
  });

  it("peer.send without an awaited reply writes an audit row and registers no wait", async () => {
    const sent = await run(ops, "peer.send", deps, {
      fromBotId: "alpha",
      toBotId: "beta",
      kind: "status",
      message: "Build finished.",
    });
    const messageId = String(sent.messageId);
    expect(sent.awaitsReply).toBe(false);
    expect(sent.waitId).toBeUndefined();
    expect(getPeerMessage(db, messageId)).toMatchObject({ status: "sent", awaitsReply: false, waitDedupKey: null });
    expect(await Effect.runPromise(wakeupSvc.waitService.getWaitByDedupKey(peerReplyWaitKey(messageId)))).toBeUndefined();

    const err = await runError(ops, "peer.reply", deps, { messageId, fromBotId: "beta", message: "ok" });
    expect(err.code).toBe("reply-not-expected");
  });

  it("a calling Bot may name itself as sender, and never another Bot (send and reply)", async () => {
    const asAlpha: CortexOpDeps = { ...deps, callerBotId: "alpha" };
    const question = { toBotId: "beta", kind: "question", message: "Which region?" };

    const spoofedSend = await runError(ops, "peer.send", asAlpha, { ...question, fromBotId: "beta", toBotId: "alpha" });
    expect(spoofedSend.code).toBe("sender-mismatch");
    expect(listPeerMessages(db, "alpha").length).toBe(0);
    expect(turns.length).toBe(0);

    const sent = await run(ops, "peer.send", asAlpha, { ...question, fromBotId: "alpha" });
    const messageId = String(sent.messageId);

    // Alpha names the real recipient to answer its own question: refused, reply slot stays open.
    const spoofedReply = await runError(ops, "peer.reply", asAlpha, { messageId, fromBotId: "beta", message: "forged" });
    expect(spoofedReply.code).toBe("sender-mismatch");
    expect(getPeerMessage(db, messageId)?.status).toBe("awaiting-reply");
    expect(turns.length).toBe(1);

    const asBeta: CortexOpDeps = { ...deps, callerBotId: "beta" };
    const replied = await run(ops, "peer.reply", asBeta, { messageId, fromBotId: "beta", message: "eu-west-1" });
    expect(replied.repliedBy).toBe("beta");
  });

  it("resolves the calling Bot of a session from server records: Home Chat, worker chat (archived too), else none", () => {
    const spawned = spawnBotWorker(db, "alpha", { name: "Scout" });
    if (!spawned.ok) throw new Error(spawned.error);
    expect(findCallerBotIdForSession(db, homeSession("beta"))).toBe("beta");
    expect(findCallerBotIdForSession(db, spawned.worker.sessionId)).toBe("alpha");
    // Archiving a worker must not turn its chat into an unbound sender.
    db.prepare("UPDATE cortex_bot_workers SET archived_at = ? WHERE id = ?").run(Date.now(), spawned.worker.id);
    expect(findCallerBotIdForSession(db, spawned.worker.sessionId)).toBe("alpha");
    expect(findCallerBotIdForSession(db, "some-general-chat")).toBeNull();
  });

  it("appends a durable Home Chat turn when no turn runner is installed", async () => {
    installPeerTurnRunner(null);
    const sent = await run(ops, "peer.send", deps, {
      fromBotId: "alpha",
      toBotId: "beta",
      kind: "handoff",
      message: "Take over the migration.",
    });
    expect(sent.delivery).toBe("appended");
    const stored = getChatTurns(db, homeSession("beta"));
    expect(stored.some((t) => t.role === "user" && t.content.includes("Take over the migration."))).toBe(true);
  });

  it("rejects unknown peers, unknown senders and self sends", async () => {
    const base = { kind: "question", message: "hi" } as const;
    expect((await runError(ops, "peer.send", deps, { ...base, fromBotId: "alpha", toBotId: "ghost" })).code).toBe("unknown-peer");
    expect((await runError(ops, "peer.send", deps, { ...base, fromBotId: "ghost", toBotId: "beta" })).code).toBe("unknown-peer");
    expect((await runError(ops, "peer.send", deps, { ...base, fromBotId: "alpha", toBotId: "alpha" })).code).toBe("invalid-params");
    expect(listPeerMessages(db, "alpha").length).toBe(0);
  });

  it("fails closed when a reply is awaited but no WaitService is installed", async () => {
    installBotWorkerWakeupService(null);
    const err = await runError(ops, "peer.send", deps, {
      fromBotId: "alpha",
      toBotId: "beta",
      kind: "question",
      message: "hi",
    });
    expect(err.code).toBe("wait-service-unavailable");
    expect(listPeerMessages(db, "alpha").length).toBe(0);
  });

  it("peer.reply errors: unknown id, wrong replier, double reply", async () => {
    expect((await runError(ops, "peer.reply", deps, { messageId: "peer_nope", fromBotId: "beta", message: "x" })).code).toBe("unknown-message");

    const sent = await run(ops, "peer.send", deps, { fromBotId: "alpha", toBotId: "beta", kind: "question", message: "q?" });
    const messageId = String(sent.messageId);

    expect((await runError(ops, "peer.reply", deps, { messageId, fromBotId: "alpha", message: "self" })).code).toBe("not-recipient");
    expect(getPeerMessage(db, messageId)?.status).toBe("awaiting-reply");

    await run(ops, "peer.reply", deps, { messageId, fromBotId: "beta", message: "first" });
    const turnsAfterFirst = turns.length;
    const dup = await runError(ops, "peer.reply", deps, { messageId, fromBotId: "beta", message: "second" });
    expect(dup.code).toBe("already-replied");
    // The second reply neither overwrote the row nor woke the sender again.
    expect(getPeerMessage(db, messageId)?.replyBody).toBe("first");
    expect(turns.length).toBe(turnsAfterFirst);
  });

  it("records a late reply after the wait was cancelled and still wakes the sender", async () => {
    const sent = await run(ops, "peer.send", deps, { fromBotId: "alpha", toBotId: "beta", kind: "question", message: "q?" });
    const messageId = String(sent.messageId);
    const wait = await Effect.runPromise(wakeupSvc.waitService.getWaitByDedupKey(peerReplyWaitKey(messageId)));
    await Effect.runPromise(wakeupSvc.waitService.cancelWait(wait!.waitId));

    const replied = await run(ops, "peer.reply", deps, { messageId, fromBotId: "beta", message: "late answer" });
    expect(replied.waitResolved).toBe(false);
    expect(getPeerMessage(db, messageId)?.status).toBe("replied");
    expect(turns[turns.length - 1]?.message).toContain("late answer");
  });

  describe("team.delegate", () => {
    const seen: ToolPosture[] = [];
    const executeLeg: FleetLegExecutor = (brief, leg) =>
      Effect.sync(() => {
        seen.push(resolveLegPosture(brief.policy, leg.requestedPolicy, "edits-only"));
        const childRunId = `child-${leg.peerBotId}`;
        return {
          report: {
            schemaVersion: "c5-delegation-report.v1" as const,
            delegationId: brief.delegationId,
            childRunId,
            reportedStatus: "completed" as const,
            summary: `${leg.peerBotId} done`,
            claimedTokensUsed: 100,
            claimedCostUsd: 0.01,
            completedAt: new Date().toISOString(),
          },
          assessment: deriveRunAssessment({
            runId: childRunId,
            assessedAt: new Date().toISOString(),
            trace: { outcome: "completed", durationMs: 50, iterations: 1 },
            receipt: {
              verdict: "tool-grounded",
              confidence: 0.9,
              toolsUsedCount: 1,
              toolCallsOk: 1,
              toolCallsFailed: 0,
              deliverablesProduced: 1,
              deliverablesMissing: 0,
            },
            btps: { totalBilledTokens: 100, solvedTasks: 1, estimatedCostUsd: 0.01 },
          }),
        };
      });

    beforeEach(async () => {
      seen.length = 0;
      await createAutonomic(db, gateway, {
        id: "boss",
        name: "Boss",
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        toolPosture: "edits-only",
      });
      updateBotTeam(db, "boss", {
        role: "orchestrator",
        teamConfig: {
          pattern: "router",
          peers: [
            { peerBotId: "alpha", allowedVerbs: ["delegate_to_bot"], maxCostUsd: 0.2, maxTokens: 10_000, toolPosture: "require-approval" },
          ],
        },
      });
    });

    it("runs a governed plan and keeps the child posture a subset of the parent", async () => {
      const delegateOps = makeFleetPeerOps({ executeLeg });
      const res = await run(delegateOps, "team.delegate", deps, { botId: "boss", task: "Audit the repo", parentRunId: "run-del-1" });
      expect(res.status).toBe("completed");
      expect(res.parentRunId).toBe("run-del-1");
      const legs = res.legs as Array<{ childBotId: string; status: string; childPosture: string; parentPosture: string }>;
      expect(legs.length).toBe(1);
      expect(legs[0]).toMatchObject({ childBotId: "alpha", status: "completed", parentPosture: "edits-only", childPosture: "require-approval" });
      // The posture the live executor would build the peer with (runtime brief + the leg's own request).
      expect(seen[0]).toBe("require-approval");
    });

    it("rejects a requested posture above the parent", async () => {
      const delegateOps = makeFleetPeerOps({ executeLeg });
      const err = await runError(delegateOps, "team.delegate", deps, {
        botId: "boss",
        task: "Escalate",
        peerAssignments: [{ peerBotId: "alpha", toolPosture: "auto" }],
      });
      expect(err.code).toBe("posture-escalation-rejected");
      expect(seen.length).toBe(0);
    });

    it("rejects delegation from a bot that is not an orchestrator", async () => {
      const delegateOps = makeFleetPeerOps({ executeLeg });
      const err = await runError(delegateOps, "team.delegate", deps, { botId: "beta", task: "x" });
      expect(err.code).toBe("not-orchestrator");
    });

    it("passes deps.ingest into runGovernedDelegationPlan so child run events are persisted", async () => {
      await createAutonomic(db, gateway, {
        id: "gamma-test",
        name: "Gamma Test Bot",
        provider: "test",
        model: "test-model",
        toolPosture: "read-only",
      });
      updateBotTeam(db, "boss", {
        role: "orchestrator",
        teamConfig: {
          pattern: "router",
          peers: [
            { peerBotId: "gamma-test", allowedVerbs: ["delegate_to_bot"], maxCostUsd: 0.2, maxTokens: 10_000, toolPosture: "read-only" },
          ],
        },
      });
      const ingested: Array<{ agentId: string; runId: string; tag: string }> = [];
      const ingest = {
        handleEvent: (agentId: string, runId: string, msg: { readonly event: { readonly _tag: string } }) => {
          ingested.push({ agentId, runId, tag: msg.event._tag });
          return Effect.void;
        },
      };
      const res = await run(ops, "team.delegate", { ...deps, ingest }, { botId: "boss", task: "Audit with ingest", parentRunId: "run-del-ingest" });
      expect(res.status).toBe("completed");
      expect(ingested.length).toBeGreaterThan(0);
      expect(ingested.some((e) => e.tag === "RunReceiptRecorded")).toBe(true);
    });
  });
});
