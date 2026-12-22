/**
 * Item 221 Slice B — Server tests for:
 * 1. Live user steering while background agents/processes run (`/chat/steer` & `/chat/steer/status`)
 * 2. Worker drill-in steering (`POST /api/autonomics/:id/workers/:workerId/steer`)
 * 3. Worker drill-in continuation (`POST /api/autonomics/:id/workers/:workerId/continue` — live snapshot + seeded fallback)
 * 4. Runtime bridge preservation of `parentRunId`, retained snapshots, and `UserSteeringQueued` / `UserSteeringApplied` streaming.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import type { ChildAgentHandle, ChildAgentInfo } from "@reactive-agents/runtime";
import { autonomicsRouter } from "../api/autonomics.js";
import { chatSteerRoute } from "../api/chat-steer-route.js";
import { getChatTurns } from "../db/chat-queries.js";
import { openDatabase } from "../db/schema.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { DetachedTurns, type ChatStreamEvent } from "../services/chat-detached-turn.js";
import {
  installBotWorkerDetachedTurns,
  installBotWorkerStreamBroadcaster,
  resetLiveWorkerStreams,
} from "../services/bot-worker-live-stream.js";
import {
  getRetainedWorkerSnapshot,
  resetRetainedWorkerSnapshots,
  settleRuntimeSubAgentWorker,
  syncRuntimeSubAgentIngestEvent,
  upsertRuntimeSubAgentWorker,
} from "../services/bot-worker-runtime-bridge.js";
import { spawnBotWorker, updateBotWorkerRuntimeState } from "../services/bot-workers.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";

const dbPath = tmpDbPath("live-steering-221b");
const db = openDatabase(dbPath);
const svc = new ChatSessionService(db);

function seedConfiguredBot(botId: string, name = "Research Bot"): void {
  const now = Date.now();
  db.prepare(
    `INSERT OR REPLACE INTO cortex_agents (agent_id, name, status, config, created_at, updated_at)
     VALUES (?, ?, 'active', ?, ?, ?)`,
  ).run(
    botId,
    name,
    JSON.stringify({
      provider: "test",
      model: "test-model",
      toolPosture: "explicit",
      autonomic: {
        manifest: {
          schemaVersion: 1,
          identity: { id: botId, name, role: "researcher" },
          models: { primary: { provider: "test", model: "test-model" } },
        },
      },
    }),
    now,
    now,
  );
}

const fakeGateway = {
  list: () => [],
  start: async () => ({ ok: true }),
  stop: async () => ({ ok: true }),
  triggerNow: async () => ({ runId: "r-1", agentId: "bot-1" }),
} as unknown as Parameters<typeof autonomicsRouter>[1];

beforeEach(() => {
  resetLiveWorkerStreams();
  resetRetainedWorkerSnapshots();
});

afterAll(async () => {
  installBotWorkerDetachedTurns(null);
  installBotWorkerStreamBroadcaster(null);
  resetLiveWorkerStreams();
  resetRetainedWorkerSnapshots();
  await svc.disposeAll();
  db.close();
  rmDbFiles(dbPath);
});

describe("Item 221B: /chat/steer & /chat/steer/status with active background work", () => {
  it("reports background work status and accepts live steering while background children run", async () => {
    const sessionId = await svc.createSession({
      agentConfig: { provider: "test", model: "test-model", enableTools: true },
    });
    const childInfo: ChildAgentInfo = {
      id: "run-1.btc-worker-01",
      name: "btc-worker",
      task: "Fetch BTC price",
      status: "running",
      startedAt: Date.now(),
    };
    const steered: string[] = [];
    const childHandle: ChildAgentHandle = {
      id: childInfo.id,
      name: childInfo.name,
      task: childInfo.task,
      startedAt: childInfo.startedAt,
      status: () => "running",
      steer: (text) => {
        steered.push(text);
        return { accepted: true, id: "child-steer-1" };
      },
      stop: () => {},
      pause: () => {},
      resume: () => {},
    };

    let releaseTurn: () => void = () => {};
    const gate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const parentSteered: string[] = [];
    const fakeRunHandle = Object.assign(
      (async function* () {
        yield { _tag: "TextDelta", text: "spawning children" };
        await gate;
        yield { _tag: "StreamCompleted", output: "done", metadata: { tokensUsed: 3 }, taskId: "run-1" };
      })(),
      {
        steer: (text: string) => {
          parentSteered.push(text);
          return { accepted: true as const, id: "parent-s1" };
        },
        children: () => [childInfo],
        child: (id: string) => (id === childInfo.id ? childHandle : undefined),
      },
    );

    const app = new Elysia().use(
      chatSteerRoute(svc, {
        countActiveWorkers: () => 1,
        countActiveProcesses: () => 2,
      }),
    );

    const streamDone = (async () => {
      for await (const ev of svc.turnStops.steering.track(sessionId, fakeRunHandle)) {
        if (ev._tag === "TextDelta") {
          const statusRes = await app.handle(
            new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer/status`),
          );
          expect(statusRes.status).toBe(200);
          expect(await statusRes.json()).toMatchObject({
            live: true,
            activeChildren: 1,
            activeWorkers: 1,
            activeProcesses: 2,
            hasBackgroundWork: true,
            mode: "steer-live",
          });

          // Live child lookup works via ChatTurnSteering.findLiveChild
          expect(svc.turnStops.steering.findLiveChild(childInfo.id)?.handle).toBe(childHandle);

          const steerRes = await app.handle(
            new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text: "prioritize ETH over BTC" }),
            }),
          );
          expect(steerRes.status).toBe(200);
          expect(await steerRes.json()).toEqual({
            accepted: true,
            id: "parent-s1",
            mode: "live",
            backgroundWork: {
              activeChildren: 1,
              activeWorkers: 1,
              activeProcesses: 2,
              hasBackgroundWork: true,
            },
          });
          releaseTurn();
        }
      }
    })();

    await streamDone;
    expect(parentSteered).toEqual(["prioritize ETH over BTC"]);
    expect(svc.turnStops.steering.findLiveChild(childInfo.id)).toBeUndefined();
  });

  it("routes live steering as wake-continuation when turn settled but background workers/processes are active", async () => {
    const sessionId = await svc.createSession({
      agentConfig: { provider: "test", model: "test-model", enableTools: true },
    });
    const wokeCalls: Array<{ sessionId: string; text: string }> = [];
    const app = new Elysia().use(
      chatSteerRoute(svc, {
        countActiveWorkers: () => 2,
        countActiveProcesses: () => 1,
        startWakeTurn: (sid, text) => {
          wokeCalls.push({ sessionId: sid, text });
          return { started: true, id: "wake-1" };
        },
      }),
    );

    const statusRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer/status`),
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      live: false,
      activeWorkers: 2,
      activeProcesses: 1,
      hasBackgroundWork: true,
      mode: "wake-continuation",
    });

    const steerRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "also include SOL in the summary" }),
      }),
    );
    expect(steerRes.status).toBe(200);
    expect(await steerRes.json()).toEqual({
      accepted: true,
      id: "wake-1",
      mode: "wake-continuation",
      routedAsContinuation: true,
      started: true,
      backgroundWork: {
        activeChildren: 0,
        activeWorkers: 2,
        activeProcesses: 1,
        hasBackgroundWork: true,
      },
    });
    expect(wokeCalls).toEqual([{ sessionId, text: "also include SOL in the summary" }]);

    // Empty text still fails with 422 even in wake-continuation mode
    const emptyRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/chat/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "   " }),
      }),
    );
    expect(emptyRes.status).toBe(422);
  });
});

describe("Item 221B: /api/autonomics/:id/workers/:workerId/steer & /continue", () => {
  it("steers a running runtime subagent via ChildAgentHandle and broadcasts UserSteeringQueued", async () => {
    const botId = "bot-steer-1";
    seedConfiguredBot(botId);

    const spawned = spawnBotWorker(db, botId, {
      name: "crypto-btc",
      status: "running",
      parentRunId: "parent-run-1",
      subAgentId: "sub-btc-1",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const detached = new DetachedTurns();
    installBotWorkerDetachedTurns(detached);
    const broadcasted: ChatStreamEvent[] = [];
    installBotWorkerStreamBroadcaster((_sid, _subId, event) => {
      broadcasted.push(event);
    });

    const childReceived: string[] = [];
    const childHandle: ChildAgentHandle = {
      id: "sub-btc-1",
      name: "crypto-btc",
      task: "Check BTC",
      startedAt: Date.now(),
      status: () => "running",
      steer: (text) => {
        childReceived.push(text);
        return { accepted: true, id: "st-42" };
      },
      stop: () => {},
      pause: () => {},
      resume: () => {},
    };

    const app = new Elysia().use(
      autonomicsRouter(db, fakeGateway, { db }, undefined, {
        workerContinuity: {
          resolveChildHandle: (w) => (w.subAgentId === "sub-btc-1" ? childHandle : undefined),
        },
      }),
    );

    const res = await app.handle(
      new Request(`http://localhost/api/autonomics/${botId}/workers/${spawned.worker.id}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "check 24h volume too" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accepted: true,
      id: "st-42",
      workerId: spawned.worker.id,
      subAgentId: "sub-btc-1",
      target: "runtime-child",
    });
    expect(childReceived).toEqual(["check 24h volume too"]);
    expect(broadcasted.some((e) => e._tag === "UserSteeringQueued" && e.id === "st-42")).toBe(true);

    // Subsequent UserSteeringApplied from ingest enriches text from the queued map and emits SteeringApplied
    syncRuntimeSubAgentIngestEvent(db, botId, "sub-btc-1", {
      _tag: "UserSteeringApplied",
      subAgentId: "sub-btc-1",
      id: "st-42",
      iteration: 3,
    });
    expect(
      broadcasted.some(
        (e) =>
          e._tag === "SteeringApplied" &&
          e.id === "st-42" &&
          e.iteration === 3 &&
          (e as { text?: string }).text === "check 24h volume too",
      ),
    ).toBe(true);
  });

  it("rejects steering a finished worker with 409 worker-not-running", async () => {
    const botId = "bot-steer-finished";
    seedConfiguredBot(botId);
    const spawned = spawnBotWorker(db, botId, {
      name: "crypto-eth",
      status: "completed",
      subAgentId: "sub-eth-1",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const app = new Elysia().use(autonomicsRouter(db, fakeGateway, { db }));
    const res = await app.handle(
      new Request(`http://localhost/api/autonomics/${botId}/workers/${spawned.worker.id}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "too late" }),
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ accepted: false, reason: "worker-not-running" });
  });

  it("continues a finished worker via live runtime snapshot when available", async () => {
    const botId = "bot-continue-live";
    seedConfiguredBot(botId);
    const spawned = spawnBotWorker(db, botId, {
      name: "crypto-xrp",
      status: "completed",
      parentRunId: "parent-2",
      subAgentId: "sub-xrp-1",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const app = new Elysia().use(
      autonomicsRouter(db, fakeGateway, { db }, undefined, {
        workerContinuity: {
          continueRuntimeChild: async ({ subAgentId, message }) => {
            expect(subAgentId).toBe("sub-xrp-1");
            expect(message).toBe("add weekly RSI");
            return {
              ok: true,
              childId: "sub-xrp-1-cont",
              status: "completed",
              reply: "Weekly RSI for XRP is 61.4.",
              tokensUsed: 120,
              toolsUsed: ["web-search"],
            };
          },
        },
      }),
    );

    const res = await app.handle(
      new Request(`http://localhost/api/autonomics/${botId}/workers/${spawned.worker.id}/continue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "add weekly RSI" }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      mode: "live-snapshot",
      resumedLive: true,
      sessionId: spawned.worker.sessionId,
      continuedFrom: "sub-xrp-1",
      childId: "sub-xrp-1-cont",
      reply: "Weekly RSI for XRP is 61.4.",
      started: true,
    });

    const turns = getChatTurns(db, spawned.worker.sessionId);
    expect(turns.some((t) => t.role === "user" && t.content === "add weekly RSI")).toBe(true);
    expect(turns.some((t) => t.role === "assistant" && t.content === "Weekly RSI for XRP is 61.4.")).toBe(true);
  });

  it("falls back cleanly to seeded session continuation when runtime snapshot is evicted/unavailable", async () => {
    const botId = "bot-continue-fallback";
    seedConfiguredBot(botId);
    const spawned = spawnBotWorker(db, botId, {
      name: "crypto-xlm",
      status: "completed",
      subAgentId: "sub-xlm-evicted",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const seededCalls: Array<{ workerId: string; message: string }> = [];
    const app = new Elysia().use(
      autonomicsRouter(db, fakeGateway, { db }, undefined, {
        workerContinuity: {
          continueRuntimeChild: async () => ({
            ok: false,
            reason: "not-found",
            message: "Snapshot evicted",
          }),
          runSeededContinuation: (worker, message) => {
            seededCalls.push({ workerId: worker.id, message });
            return { started: true };
          },
        },
      }),
    );

    const res = await app.handle(
      new Request(`http://localhost/api/autonomics/${botId}/workers/${spawned.worker.id}/continue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "compare XLM to XRP fees" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      mode: "seeded-session",
      resumedLive: false,
      fallbackReason: "not-found",
      sessionId: spawned.worker.sessionId,
      continuedFrom: "sub-xlm-evicted",
      started: true,
    });
    expect(seededCalls).toEqual([{ workerId: spawned.worker.id, message: "compare XLM to XRP fees" }]);

    // Attempting to continue while running returns 409 still-running
    updateBotWorkerRuntimeState(db, botId, spawned.worker.id, { status: "running" });
    const runningRes = await app.handle(
      new Request(`http://localhost/api/autonomics/${botId}/workers/${spawned.worker.id}/continue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "still running" }),
      }),
    );
    expect(runningRes.status).toBe(409);
    expect(await runningRes.json()).toMatchObject({ ok: false, reason: "still-running" });
  });

  it("preserves parentRunId linkage and retains bounded runtime snapshot on settlement", () => {
    const botId = "bot-bridge-snapshot";
    seedConfiguredBot(botId);

    const w1 = upsertRuntimeSubAgentWorker(db, {
      parentBotId: botId,
      subAgentId: "sub-snap-1",
      name: "snap-worker",
      task: "Analyze market",
      status: "running",
    });
    expect(w1).not.toBeNull();

    // Later event supplies parentRunId: linkage is preserved on cortex_bot_workers
    upsertRuntimeSubAgentWorker(db, {
      parentBotId: botId,
      subAgentId: "sub-snap-1",
      parentRunId: "parent-run-99",
      status: "running",
    });

    const settled = settleRuntimeSubAgentWorker(db, {
      parentBotId: botId,
      subAgentId: "sub-snap-1",
      parentRunId: "parent-run-99",
      status: "completed",
      output: "Market analysis complete.",
      tokensUsed: 500,
    });
    expect(settled?.parentRunId).toBe("parent-run-99");

    const snap = getRetainedWorkerSnapshot("sub-snap-1");
    expect(snap).toMatchObject({
      subAgentId: "sub-snap-1",
      parentRunId: "parent-run-99",
      parentBotId: botId,
      status: "completed",
      output: "Market analysis complete.",
    });
  });
});
