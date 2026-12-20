import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { EventBus, EventBusLive } from "../src/index.js";
import type { AgentEvent, AgentEventTag } from "../src/index.js";
import type { PlatformAgentEvent } from "../src/types/events/platform-events.js";

describe("Persistent bot fact events", () => {
  it("declares all 5 tags on AgentEventTag and assigns to AgentEvent and PlatformAgentEvent", () => {
    const tags: readonly AgentEventTag[] = [
      "BotHomeFact",
      "WorkItemFact",
      "WakeupBoundaryFact",
      "DecisionGateFact",
      "WaitServiceFact",
    ];

    const botHome: PlatformAgentEvent = {
      _tag: "BotHomeFact",
      runId: "r1",
      agentId: "a1",
      action: "loaded",
      schemaVersion: 1,
      reason: "boot",
      timestamp: 1000,
      metadata: { path: "bot.yaml" },
    };

    const workItem: PlatformAgentEvent = {
      _tag: "WorkItemFact",
      runId: "r1",
      agentId: "a1",
      workItemId: "wi1",
      action: "transitioned",
      fromStatus: null,
      toStatus: "in_progress",
      version: 2,
      reason: "claimed",
      actor: "a1",
      timestamp: 1001,
      metadata: { source: "queue" },
    };

    const wakeup: PlatformAgentEvent = {
      _tag: "WakeupBoundaryFact",
      runId: "r1",
      agentId: "a1",
      messageId: "m1",
      senderId: "s1",
      kind: "webhook",
      outcome: "rejected",
      hopCount: 3,
      trust: "external",
      origin: "gateway",
      reason: "max_hops",
      field: "hopCount",
      timestamp: 1002,
      metadata: {},
    };

    const decisionGate: PlatformAgentEvent = {
      _tag: "DecisionGateFact",
      runId: "r1",
      agentId: "a1",
      gateId: "g1",
      workItemId: "wi1",
      kind: "approval",
      action: "answered",
      decision: "approved",
      decidedBy: "owner",
      reason: "looks good",
      timestamp: 1003,
      metadata: {},
    };

    const waitService: PlatformAgentEvent = {
      _tag: "WaitServiceFact",
      runId: "r1",
      agentId: "a1",
      waitId: "w1",
      dedupKey: "dk1",
      eventName: "build.done",
      workItemId: "wi1",
      action: "woken",
      deadlineAt: 2000,
      wakeupId: "wk1",
      reason: "matched",
      timestamp: 1004,
      metadata: {},
    };

    const events: readonly AgentEvent[] = [
      botHome,
      workItem,
      wakeup,
      decisionGate,
      waitService,
    ];

    expect(events.map((e) => e._tag)).toEqual([...tags]);
  });

  it("round-trips each bot fact event through EventBus.on with narrowing", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const ref = yield* Ref.make<AgentEventTag[]>([]);
        const record = (tag: AgentEventTag) =>
          Ref.update(ref, (prev) => [...prev, tag]);

        yield* bus.on("BotHomeFact", (e) => record(e._tag));
        yield* bus.on("WorkItemFact", (e) => record(e._tag));
        yield* bus.on("WakeupBoundaryFact", (e) => record(e._tag));
        yield* bus.on("DecisionGateFact", (e) => record(e._tag));
        yield* bus.on("WaitServiceFact", (e) => record(e._tag));

        yield* bus.publish({
          _tag: "BotHomeFact",
          agentId: "a1",
          action: "compiled",
          timestamp: 1,
        });
        yield* bus.publish({
          _tag: "WorkItemFact",
          agentId: "a1",
          workItemId: "wi1",
          action: "created",
          toStatus: "pending",
          timestamp: 2,
        });
        yield* bus.publish({
          _tag: "WakeupBoundaryFact",
          outcome: "started",
          timestamp: 3,
        });
        yield* bus.publish({
          _tag: "DecisionGateFact",
          gateId: "g1",
          workItemId: "wi1",
          kind: "decision",
          action: "opened",
          timestamp: 4,
        });
        yield* bus.publish({
          _tag: "WaitServiceFact",
          waitId: "w1",
          action: "registered",
          timestamp: 5,
        });

        return yield* Ref.get(ref);
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(seen).toEqual([
      "BotHomeFact",
      "WorkItemFact",
      "WakeupBoundaryFact",
      "DecisionGateFact",
      "WaitServiceFact",
    ]);
  });
});
