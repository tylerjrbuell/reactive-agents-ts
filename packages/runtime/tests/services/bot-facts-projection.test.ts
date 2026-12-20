import { describe, expect, it } from "bun:test";
import { Duration, Effect, Fiber, Layer, TestClock, TestContext } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { compileBotHomePolicy } from "../../src/bot-home-policy.js";
import { RunStoreLive, RunStoreService } from "../../src/services/run-store.js";
import { WaitService, WaitServiceLive } from "../../src/services/wait-service.js";
import {
  translateAgentMessageToLLMMessage,
  validateAgentMessage,
} from "../../src/services/wakeup-boundary.js";
import type { BotFactAgentEvent } from "../../src/services/bot-fact-emitter.js";

const BOT_FACT_TAGS = new Set<AgentEvent["_tag"]>([
  "BotHomeFact",
  "WorkItemFact",
  "WakeupBoundaryFact",
  "DecisionGateFact",
  "WaitServiceFact",
]);

const makeHarnessLayer = () => {
  const storeLayer = RunStoreLive(":memory:");
  const waitLayer = WaitServiceLive.pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(TestContext.TestContext, EventBusLive, storeLayer, waitLayer);
};

const makeNoBusLayer = () => {
  const storeLayer = RunStoreLive(":memory:");
  const waitLayer = WaitServiceLive.pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(TestContext.TestContext, storeLayer, waitLayer);
};

const captureFacts = () =>
  Effect.gen(function* () {
    const bus = yield* EventBus;
    const events: BotFactAgentEvent[] = [];
    const unsub = yield* bus.subscribe((event) =>
      Effect.sync(() => {
        if (BOT_FACT_TAGS.has(event._tag)) {
          events.push(event as BotFactAgentEvent);
        }
      }),
    );
    return { events, unsub };
  });

const validManifest = {
  schemaVersion: 1 as const,
  id: "bot-alpha",
  name: "Bot Alpha",
  autonomy: {
    defaultAction: "deny" as const,
    tools: { allow: ["file-read"] },
  },
};

const validWakeupMessage = {
  messageId: "msg-1",
  senderId: "bot-sender",
  recipientId: "bot-alpha",
  kind: "handoff" as const,
  hopCount: 1,
  trust: "peer" as const,
  origin: "inter-agent",
  payload: "Please summarize PR #42",
  timestamp: 1_700_000_000_000,
};

describe("bot-facts projection onto optional EventBus", () => {
  it("emits BotHomeFact on compiled and rejected policy compilation", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const { events, unsub } = yield* captureFacts();
        yield* compileBotHomePolicy(validManifest);
        yield* compileBotHomePolicy({
          ...validManifest,
          id: "bot-conflict",
          autonomy: {
            tools: { allow: ["shell-execute"], deny: ["shell-execute"] },
          },
        }).pipe(Effect.flip);
        unsub();
        return events;
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      _tag: "BotHomeFact",
      agentId: "bot-alpha",
      action: "compiled",
      schemaVersion: 1,
    });
    expect(events[1]).toMatchObject({
      _tag: "BotHomeFact",
      agentId: "bot-conflict",
      action: "rejected",
      reason: "conflicting-rules",
    });
  });

  it("emits WorkItemFact lifecycle transitions (created, transitioned, completed, cancelled)", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const { events, unsub } = yield* captureFacts();
        const store = yield* RunStoreService;

        yield* store.createWorkItem({
          workItemId: "wi-1",
          agentId: "bot-alpha",
          title: "Ship feature",
          runId: "run-1",
          actor: "planner",
          reason: "initial",
          timestamp: 100,
        });
        yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 1,
          toStatus: "in_progress",
          actor: "worker",
          timestamp: 200,
        });
        yield* store.transitionWorkItem({
          workItemId: "wi-1",
          expectedVersion: 2,
          toStatus: "done",
          actor: "worker",
          reason: "all checks green",
          timestamp: 300,
        });

        yield* store.createWorkItem({
          workItemId: "wi-2",
          agentId: "bot-alpha",
          title: "Abandoned task",
          timestamp: 400,
        });
        yield* store.transitionWorkItem({
          workItemId: "wi-2",
          expectedVersion: 1,
          toStatus: "cancelled",
          reason: "superseded",
          timestamp: 500,
        });

        unsub();
        return events;
      }).pipe(Effect.provide(makeHarnessLayer())),
    );

    expect(events.map((e) => e._tag)).toEqual([
      "WorkItemFact",
      "WorkItemFact",
      "WorkItemFact",
      "WorkItemFact",
      "WorkItemFact",
    ]);
    expect(events[0]).toMatchObject({
      _tag: "WorkItemFact",
      runId: "run-1",
      agentId: "bot-alpha",
      workItemId: "wi-1",
      action: "created",
      fromStatus: null,
      toStatus: "planned",
      version: 1,
      actor: "planner",
      reason: "initial",
      timestamp: 100,
    });
    expect(events[1]).toMatchObject({
      _tag: "WorkItemFact",
      workItemId: "wi-1",
      action: "transitioned",
      fromStatus: "planned",
      toStatus: "in_progress",
      version: 2,
      actor: "worker",
      timestamp: 200,
    });
    expect(events[2]).toMatchObject({
      _tag: "WorkItemFact",
      workItemId: "wi-1",
      action: "completed",
      fromStatus: "in_progress",
      toStatus: "done",
      version: 3,
      reason: "all checks green",
      timestamp: 300,
    });
    expect(events[4]).toMatchObject({
      _tag: "WorkItemFact",
      workItemId: "wi-2",
      action: "cancelled",
      fromStatus: "planned",
      toStatus: "cancelled",
      version: 2,
      reason: "superseded",
      timestamp: 500,
    });
  });

  it("emits DecisionGateFact on opened, answered (denied), and cancelled", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const { events, unsub } = yield* captureFacts();
        const store = yield* RunStoreService;

        yield* store.createWorkItem({
          workItemId: "wi-gate",
          agentId: "bot-alpha",
          title: "Needs approval",
          runId: "run-gate",
          timestamp: 10,
        });
        yield* store.openDecisionGate({
          gateId: "gate-1",
          workItemId: "wi-gate",
          kind: "approval",
          prompt: "Deploy to prod?",
          runId: "run-gate",
          timestamp: 20,
        });
        yield* store.answerDecisionGate({
          gateId: "gate-1",
          decision: "denied",
          decidedBy: "reviewer",
          reason: "freeze window",
          timestamp: 30,
        });
        // Idempotent replay should not emit a duplicate answered fact
        yield* store.answerDecisionGate({
          gateId: "gate-1",
          decision: "denied",
          decidedBy: "reviewer",
          reason: "freeze window",
          timestamp: 31,
        });

        yield* store.openDecisionGate({
          gateId: "gate-2",
          workItemId: "wi-gate",
          kind: "decision",
          prompt: "Pick rollout",
          timestamp: 40,
        });
        yield* store.cancelDecisionGate("gate-2", "no longer needed", 50);
        // Idempotent replay should not emit a duplicate cancelled fact
        yield* store.cancelDecisionGate("gate-2", "no longer needed", 51);

        unsub();
        return events;
      }).pipe(Effect.provide(makeHarnessLayer())),
    );

    const gateFacts = events.filter((e) => e._tag === "DecisionGateFact");
    expect(gateFacts).toHaveLength(4);
    expect(gateFacts[0]).toMatchObject({
      _tag: "DecisionGateFact",
      runId: "run-gate",
      agentId: "bot-alpha",
      gateId: "gate-1",
      workItemId: "wi-gate",
      kind: "approval",
      action: "opened",
      timestamp: 20,
    });
    expect(gateFacts[1]).toMatchObject({
      _tag: "DecisionGateFact",
      runId: "run-gate",
      agentId: "bot-alpha",
      gateId: "gate-1",
      workItemId: "wi-gate",
      kind: "approval",
      action: "answered",
      decision: "denied",
      decidedBy: "reviewer",
      reason: "freeze window",
      timestamp: 30,
    });
    expect(gateFacts[2]).toMatchObject({
      _tag: "DecisionGateFact",
      gateId: "gate-2",
      workItemId: "wi-gate",
      kind: "decision",
      action: "opened",
      timestamp: 40,
    });
    expect(gateFacts[3]).toMatchObject({
      _tag: "DecisionGateFact",
      gateId: "gate-2",
      workItemId: "wi-gate",
      kind: "decision",
      action: "cancelled",
      reason: "no longer needed",
      timestamp: 50,
    });
  });

  it("emits WakeupBoundaryFact on completed validation/translation and role-spoofing rejection without duplicates", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const { events, unsub } = yield* captureFacts();

        yield* validateAgentMessage(validWakeupMessage);
        yield* translateAgentMessageToLLMMessage(validWakeupMessage);
        yield* validateAgentMessage({
          ...validWakeupMessage,
          messageId: "msg-spoof",
          role: "system",
        }).pipe(Effect.flip);

        unsub();
        return events;
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      _tag: "WakeupBoundaryFact",
      agentId: "bot-alpha",
      messageId: "msg-1",
      senderId: "bot-sender",
      kind: "handoff",
      outcome: "completed",
      hopCount: 1,
      trust: "peer",
      origin: "inter-agent",
    });
    expect(events[1]).toMatchObject({
      _tag: "WakeupBoundaryFact",
      agentId: "bot-alpha",
      messageId: "msg-1",
      outcome: "completed",
    });
    expect(events[2]).toMatchObject({
      _tag: "WakeupBoundaryFact",
      agentId: "bot-alpha",
      messageId: "msg-spoof",
      outcome: "rejected",
      reason: "role-spoofing-detected",
      field: "role",
    });
  });

  it("emits WaitServiceFact on registered, deduped, woken, expired, and cancelled", async () => {
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const { events, unsub } = yield* captureFacts();
        const waits = yield* WaitService;

        // 1) register + dedup + deliver + duplicate deliver
        yield* waits.registerWait({
          waitId: "w-1",
          dedupKey: "dk-1",
          eventName: "ci.done",
          workItemId: "wi-1",
          runId: "run-1",
          timeoutMs: 5_000,
        });
        yield* waits.registerWait({
          waitId: "w-1-dup",
          dedupKey: "dk-1",
          eventName: "ci.done",
          timeoutMs: 5_000,
        });
        yield* waits.deliverEvent({ waitId: "w-1", wakeupId: "wake-1", payload: { ok: true } });
        yield* waits.deliverEvent({ waitId: "w-1", wakeupId: "wake-2", payload: { ok: false } });

        // 2) expiry via TestClock
        const expFiber = yield* Effect.fork(
          waits.awaitWait({
            waitId: "w-exp",
            dedupKey: "dk-exp",
            eventName: "ci.timeout",
            timeoutMs: 1_000,
          }),
        );
        yield* TestClock.adjust(Duration.seconds(2));
        yield* Fiber.join(expFiber);

        // 3) cancellation
        yield* waits.registerWait({
          waitId: "w-cancel",
          dedupKey: "dk-cancel",
          eventName: "ci.cancel",
          timeoutMs: 10_000,
        });
        yield* waits.cancelWait("w-cancel");

        unsub();
        return events;
      }).pipe(Effect.provide(makeHarnessLayer())),
    );

    const actions = events.map((e) =>
      e._tag === "WaitServiceFact" ? `${e.waitId}:${e.action}` : e._tag,
    );
    expect(actions).toEqual([
      "w-1:registered",
      "w-1:deduped",
      "w-1:woken",
      "w-1:deduped",
      "w-exp:registered",
      "w-exp:expired",
      "w-cancel:registered",
      "w-cancel:cancelled",
    ]);
    expect(events[2]).toMatchObject({
      _tag: "WaitServiceFact",
      waitId: "w-1",
      action: "woken",
      wakeupId: "wake-1",
      runId: "run-1",
      workItemId: "wi-1",
    });
  });

  it("all 5 services succeed cleanly when EventBus is absent from context", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const compiled = yield* compileBotHomePolicy(validManifest);
        const store = yield* RunStoreService;
        const item = yield* store.createWorkItem({
          workItemId: "wi-nobus",
          agentId: "bot-alpha",
          title: "No bus item",
        });
        const gate = yield* store.openDecisionGate({
          gateId: "gate-nobus",
          workItemId: item.workItemId,
          kind: "approval",
          prompt: "Proceed?",
        });
        const answered = yield* store.answerDecisionGate({
          gateId: gate.gateId,
          decision: "approved",
        });
        const wakeup = yield* translateAgentMessageToLLMMessage(validWakeupMessage);
        const waits = yield* WaitService;
        const registered = yield* waits.registerWait({
          waitId: "w-nobus",
          dedupKey: "dk-nobus",
          eventName: "ci.nobus",
          timeoutMs: 5_000,
        });
        const delivered = yield* waits.deliverEvent({ waitId: "w-nobus" });

        return {
          compiledId: compiled.manifest.id,
          itemId: item.workItemId,
          gateStatus: answered.gate.status,
          wakeupRole: wakeup.role,
          registered: registered.created,
          delivered: delivered.delivered,
        };
      }).pipe(Effect.provide(makeNoBusLayer())),
    );

    expect(result).toEqual({
      compiledId: "bot-alpha",
      itemId: "wi-nobus",
      gateStatus: "answered",
      wakeupRole: "user",
      registered: true,
      delivered: true,
    });
  });
});
