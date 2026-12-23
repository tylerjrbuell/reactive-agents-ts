// Run: bun run repo test apps/cortex/server/tests/bot-worker-wakeup.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import {
  createAutonomic,
  listAutonomics,
  updateAutonomic,
  type AutonomicsGateway,
} from "../services/autonomics.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { deleteBotWorker, spawnBotWorker, stopBotWorker } from "../services/bot-workers.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";
import {
  settleRuntimeSubAgentWorker,
  upsertRuntimeSubAgentWorker,
} from "../services/bot-worker-runtime-bridge.js";
import {
  installBotWorkerWakeupService,
  makeBotWorkerWakeupService,
  type BotWorkerWakeupService,
} from "../services/bot-worker-wakeup.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

function createFakeGateway(): AutonomicsGateway {
  const running = new Set<string>();
  return {
    listProcesses: () => [...running].map((agentId) => ({ agentId, running: true, lastFiredAt: null })),
    startProcess: (agentId) => {
      running.add(agentId);
    },
    stopProcess: (agentId) => {
      running.delete(agentId);
    },
    agentRemoved: (agentId) => {
      running.delete(agentId);
    },
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
  };
}

describe("bot-worker-wakeup (WaitService.deliverEvent + WakeupBoundary, Item 212)", () => {
  let db: Database;
  let gw: AutonomicsGateway;
  let wakeCalls: Array<{ readonly sessionId: string; readonly message: string }>;
  let emittedEvents: Array<{
    readonly resource: string;
    readonly action?: string | undefined;
    readonly id?: string | undefined;
  }>;
  let wakeupSvc: BotWorkerWakeupService;

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    gw = createFakeGateway();
    wakeCalls = [];
    emittedEvents = [];

    installResourceEventEmitter((resource, action, id) => {
      emittedEvents.push({ resource, action, id });
    });

    wakeupSvc = makeBotWorkerWakeupService({
      db,
      runHomeChatTurn: async (sessionId, message) => {
        wakeCalls.push({ sessionId, message });
      },
    });
    installBotWorkerWakeupService(wakeupSvc);

    await createAutonomic(db, gw, {
      id: "alpha-bot",
      name: "Alpha Bot",
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      toolPosture: "explicit",
    });
  });

  afterEach(() => {
    installBotWorkerWakeupService(null);
    installResourceEventEmitter(null);
    db.close();
  });

  it("registers WaitService waits on worker.spawn, wakes parent Home Chat via deliverEvent on completion, and deduplicates repeat deliveries", async () => {
    const opFixture = makeTestCortexOpDeps({ db });
    const cortex = makeCortexChatTool(opFixture.deps, { posture: "auto" });
    const parsed = (await Effect.runPromise(
      cortex.handler({
        op: "worker.spawn",
        input: {
          parentBotId: "alpha-bot",
          name: "PR Reviewer",
          slug: "pr-reviewer",
          toolPosture: "read-only",
        },
      }),
    )) as { worker: { id: string; slug: string } };
    opFixture.close();
    const workerId = parsed.worker.id;

    // Durable waits registered in WaitService (0 idle tokens on parent)
    const completedWait = await Effect.runPromise(
      wakeupSvc.waitService.getWaitByDedupKey(`worker.completed:${workerId}`),
    );
    const questionWait = await Effect.runPromise(
      wakeupSvc.waitService.getWaitByDedupKey(`worker.question:${workerId}`),
    );
    expect(completedWait?.status).toBe("pending");
    expect(questionWait?.status).toBe("pending");

    // Active waits surface in listActiveWorkerWaits and listAutonomics
    const activeWaits = await wakeupSvc.listActiveWorkerWaits("alpha-bot");
    expect(activeWaits.length).toBe(1);
    expect(activeWaits[0]?.workerId).toBe(workerId);
    expect(activeWaits[0]?.workerName).toBe("PR Reviewer");

    const { autonomics } = await listAutonomics(db, gw);
    const alpha = autonomics.find((a) => a.id === "alpha-bot");
    expect(alpha?.activeWorkerWaits?.length).toBe(1);
    expect(alpha?.activeWorkerWaits?.[0]?.workerId).toBe(workerId);

    // Worker finishes -> WaitService.deliverEvent wakes parent Home Chat through WakeupBoundary
    const delivered = await wakeupSvc.deliverWorkerWakeEvent({
      parentBotId: "alpha-bot",
      workerId,
      kind: "completed",
      summary: "Reviewed PR #42: 0 blockers, ready to merge.",
    });
    expect(delivered.woken).toBe(true);
    expect(delivered.queued).toBe(false);
    expect(wakeCalls.length).toBe(1);

    const ensured = ensureBotHomeSession(db, "alpha-bot");
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(wakeCalls[0]?.sessionId).toBe(ensured.homeSessionId);
    // WakeupBoundary fence with sender attribution and clean summary
    expect(wakeCalls[0]?.message).toContain("<agent_message ");
    expect(wakeCalls[0]?.message).toContain(`senderId="${workerId}"`);
    expect(wakeCalls[0]?.message).toContain('origin="cortex:bot-worker:pr-reviewer"');
    expect(wakeCalls[0]?.message).toContain("Reviewed PR #42: 0 blockers, ready to merge.");

    // WaitService row is now resolved_event; sibling question wait cancelled
    const settledWait = await Effect.runPromise(
      wakeupSvc.waitService.getWaitByDedupKey(`worker.completed:${workerId}`),
    );
    expect(settledWait?.status).toBe("resolved_event");
    const cancelledQuestion = await Effect.runPromise(
      wakeupSvc.waitService.getWaitByDedupKey(`worker.question:${workerId}`),
    );
    expect(cancelledQuestion?.status).toBe("cancelled");
    expect((await wakeupSvc.listActiveWorkerWaits("alpha-bot")).length).toBe(0);

    // Emitted cortex.resource.changed for both bot-workers and chat
    expect(emittedEvents.some((e) => e.resource === "bot-workers" && e.id === "alpha-bot")).toBe(true);
    expect(emittedEvents.some((e) => e.resource === "chat" && e.id === ensured.homeSessionId)).toBe(true);

    // Duplicate delivery is an atomic no-op
    const dup = await wakeupSvc.deliverWorkerWakeEvent({
      parentBotId: "alpha-bot",
      workerId,
      kind: "completed",
      summary: "Duplicate report",
    });
    expect(dup.woken).toBe(false);
    expect(dup.reason).toBe("already-delivered");
    expect(wakeCalls.length).toBe(1);
  });

  it("queues wake event cleanly without firing LLM turn when parent Bot is paused, then drains on resume", async () => {
    const spawned = spawnBotWorker(db, "alpha-bot", {
      name: "Nightly Auditor",
      slug: "nightly-auditor",
      toolPosture: "read-only",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    await wakeupSvc.registerWorkerWaits({
      parentBotId: "alpha-bot",
      workerId: spawned.worker.id,
    });

    // Pause parent Bot
    const paused = await updateAutonomic(db, gw, "alpha-bot", { status: "paused" });
    expect(paused.ok).toBe(true);

    // Worker finishes while parent is paused -> queued, NOT fired
    const res = await wakeupSvc.deliverWorkerWakeEvent({
      parentBotId: "alpha-bot",
      workerId: spawned.worker.id,
      kind: "completed",
      summary: "Audit complete: 2 warnings.",
    });
    expect(res.woken).toBe(false);
    expect(res.queued).toBe(true);
    expect(res.reason).toBe("bot-paused");
    expect(wakeCalls.length).toBe(0);
    expect(wakeupSvc.getQueuedWakes("alpha-bot").length).toBe(1);

    // Resume parent Bot -> queued wake drains cleanly
    const resumed = await updateAutonomic(db, gw, "alpha-bot", { status: "active" });
    expect(resumed.ok).toBe(true);
    const drained = await wakeupSvc.drainQueuedWakes("alpha-bot");
    expect(drained).toBe(1);
    expect(wakeCalls.length).toBe(1);
    expect(wakeCalls[0]?.message).toContain("Audit complete: 2 warnings.");
    expect(wakeupSvc.getQueuedWakes("alpha-bot").length).toBe(0);
  });

  it("wakes parent Bot on worker question escalation via worker.question:<workerId>", async () => {
    const spawned = spawnBotWorker(db, "alpha-bot", {
      name: "Schema Migrator",
      slug: "schema-migrator",
      toolPosture: "read-only",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    await wakeupSvc.registerWorkerWaits({
      parentBotId: "alpha-bot",
      workerId: spawned.worker.id,
    });

    const res = await wakeupSvc.deliverWorkerWakeEvent({
      parentBotId: "alpha-bot",
      workerId: spawned.worker.id,
      kind: "question",
      summary: "Should column `archived_at` default to NULL or 0?",
    });
    expect(res.woken).toBe(true);
    expect(wakeCalls.length).toBe(1);
    expect(wakeCalls[0]?.message).toContain('kind="question"');
    expect(wakeCalls[0]?.message).toContain("Should column `archived_at` default to NULL or 0?");
  });

  it("respects wakeParentOnDone: false by skipping WaitService registration", async () => {
    const opFixture = makeTestCortexOpDeps({ db });
    const cortex = makeCortexChatTool(opFixture.deps, { posture: "auto" });
    const parsed = (await Effect.runPromise(
      cortex.handler({
        op: "worker.spawn",
        input: {
          parentBotId: "alpha-bot",
          name: "Silent Worker",
          slug: "silent-worker",
          toolPosture: "read-only",
          wakeParentOnDone: false,
        },
      }),
    )) as { worker: { id: string } };
    opFixture.close();

    const active = await wakeupSvc.listActiveWorkerWaits("alpha-bot");
    expect(active.length).toBe(0);

    const res = await wakeupSvc.deliverWorkerWakeEvent({
      parentBotId: "alpha-bot",
      workerId: parsed.worker.id,
      kind: "completed",
      summary: "Done silently.",
    });
    expect(res.woken).toBe(false);
    expect(res.reason).toBe("not-registered");
    expect(wakeCalls.length).toBe(0);
  });

  it("bridges runtime subagent spawn and settle into WaitService.deliverEvent and cancels waits on stop/delete", async () => {
    const worker = upsertRuntimeSubAgentWorker(db, {
      parentBotId: "alpha-bot",
      subAgentId: "sub-run-99",
      name: "Docs Researcher",
      task: "Find all WaitService callers.",
      status: "running",
    });
    expect(worker).not.toBeNull();
    if (!worker) return;

    // Wait was registered automatically on runtime subagent spawn
    const activeBefore = await wakeupSvc.listActiveWorkerWaits("alpha-bot");
    expect(activeBefore.some((w) => w.workerId === worker.id)).toBe(true);

    // Settling the runtime subagent triggers deliverWorkerWakeEvent asynchronously
    settleRuntimeSubAgentWorker(db, {
      parentBotId: "alpha-bot",
      subAgentId: "sub-run-99",
      status: "completed",
      output: "Found 1 production caller in bot-worker-wakeup.ts.",
    });
    // Allow microtask/promise chain to settle
    await new Promise((r) => setTimeout(r, 25));

    expect(wakeCalls.length).toBe(1);
    expect(wakeCalls[0]?.message).toContain("Found 1 production caller in bot-worker-wakeup.ts.");

    // Spawning another worker and stopping/deleting it cancels its pending waits
    const w2 = spawnBotWorker(db, "alpha-bot", {
      name: "Cancelable Worker",
      slug: "cancelable-worker",
      toolPosture: "read-only",
    });
    expect(w2.ok).toBe(true);
    if (!w2.ok) return;
    await wakeupSvc.registerWorkerWaits({ parentBotId: "alpha-bot", workerId: w2.worker.id });
    expect((await wakeupSvc.listActiveWorkerWaits("alpha-bot")).length).toBe(1);

    stopBotWorker(db, "alpha-bot", w2.worker.id);
    await wakeupSvc.cancelWorkerWaits(w2.worker.id);
    expect((await wakeupSvc.listActiveWorkerWaits("alpha-bot")).length).toBe(0);

    const w3 = spawnBotWorker(db, "alpha-bot", {
      name: "Deletable Worker",
      slug: "deletable-worker",
      toolPosture: "read-only",
    });
    expect(w3.ok).toBe(true);
    if (!w3.ok) return;
    await wakeupSvc.registerWorkerWaits({ parentBotId: "alpha-bot", workerId: w3.worker.id });
    deleteBotWorker(db, "alpha-bot", w3.worker.id);
    await wakeupSvc.cancelWorkerWaits(w3.worker.id);
    expect((await wakeupSvc.listActiveWorkerWaits("alpha-bot")).length).toBe(0);
  });

  it("falls back to appending stimulus turn to Home Chat when runHomeChatTurn is not wired", async () => {
    const passiveWakeup = makeBotWorkerWakeupService({ db });
    const spawned = spawnBotWorker(db, "alpha-bot", {
      name: "Offline Worker",
      slug: "offline-worker",
      toolPosture: "read-only",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    await passiveWakeup.registerWorkerWaits({
      parentBotId: "alpha-bot",
      workerId: spawned.worker.id,
    });
    const res = await passiveWakeup.deliverWorkerWakeEvent({
      parentBotId: "alpha-bot",
      workerId: spawned.worker.id,
      kind: "failed",
      summary: "Timed out fetching remote spec.",
    });
    expect(res.woken).toBe(true);

    const ensured = ensureBotHomeSession(db, "alpha-bot");
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    const turns = getChatTurns(db, ensured.homeSessionId);
    expect(turns.some((t) => t.role === "user" && t.content.includes("Timed out fetching remote spec."))).toBe(true);
  });
});
