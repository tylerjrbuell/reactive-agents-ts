import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { EventBus, EventBusLive } from "../src/index.js";
import type { AgentEvent, AgentEventTag, RunControllerLike, SteeringMessage, SteeringSource, SteeringRejection, UnconsumedSteering } from "../src/index.js";

describe("steering contract", () => {
  it("a RunControllerLike without drainSteering still compiles (type level)", () => {
    const legacy: RunControllerLike = { checkpoint: async () => undefined };
    expect(legacy.drainSteering).toBeUndefined();
  });

  it("drainSteering returns SteeringMessage[] when present", () => {
    const msg: SteeringMessage = { id: "s1", text: "use the other file", queuedAt: 1 };
    const withSteering: RunControllerLike = { checkpoint: async () => undefined, drainSteering: () => [msg] };
    const left: UnconsumedSteering = withSteering.drainSteering?.() ?? [];
    expect(left[0]?.id).toBe("s1");
  });

  it("UserSteeringQueued and UserSteeringApplied are AgentEvent members", () => {
    const q: AgentEventTag = "UserSteeringQueued";
    const a: AgentEventTag = "UserSteeringApplied";
    const queued: AgentEvent = { _tag: "UserSteeringQueued", runId: "r1", id: "s1", text: "hi", timestamp: 1 };
    const applied: AgentEvent = { _tag: "UserSteeringApplied", runId: "r1", id: "s1", iteration: 3, timestamp: 2 };
    expect(queued._tag).toBe(q);
    expect(applied._tag).toBe(a);
  });

  it("source is optional on SteeringMessage and UserSteeringQueued", () => {
    const source: SteeringSource = { kind: "channel", platform: "telegram", senderId: "42", routeId: "r-a" };
    const msg: SteeringMessage = { id: "s2", text: "x", queuedAt: 1, source };
    const queued: AgentEvent = { _tag: "UserSteeringQueued", runId: "r1", id: "s2", text: "x", source, timestamp: 1 };
    expect(msg.source?.kind).toBe("channel");
    expect(queued._tag === "UserSteeringQueued" && queued.source?.senderId).toBe("42");
  });

  it("ChannelSteerQueued is an AgentEvent member and carries no text", () => {
    const tag: AgentEventTag = "ChannelSteerQueued";
    const ev: AgentEvent = {
      _tag: "ChannelSteerQueued", routeId: "r-a", role: "owner", senderPlatform: "telegram",
      senderId: "42", accepted: false, reason: "no-live-run", timestamp: 1,
    };
    expect(ev._tag).toBe(tag);
    expect("text" in ev).toBe(false);
  });

  it("ChannelSteerQueued.reason is the SteeringRejection union", () => {
    const reasons: readonly SteeringRejection[] = ["queue-full", "too-long", "empty", "no-live-run"];
    for (const reason of reasons) {
      const ev: AgentEvent = {
        _tag: "ChannelSteerQueued", routeId: "r-a", role: "owner", senderPlatform: "telegram",
        senderId: "42", accepted: false, reason, timestamp: 1,
      };
      expect(ev._tag === "ChannelSteerQueued" && ev.reason).toBe(reason);
    }
    const bad: AgentEvent = {
      _tag: "ChannelSteerQueued", routeId: "r-a", role: "owner", senderPlatform: "telegram",
      senderId: "42", accepted: false,
      // @ts-expect-error a free-form string is not a SteeringRejection
      reason: "no live run",
      timestamp: 1,
    };
    expect(bad._tag).toBe("ChannelSteerQueued");
  });

  it("round-trips through EventBus.on with narrowing", async () => {
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const ref = yield* Ref.make<number | undefined>(undefined);
        yield* bus.on("UserSteeringApplied", (e) => Ref.set(ref, e.iteration));
        yield* bus.publish({ _tag: "UserSteeringApplied", runId: "r1", id: "s1", iteration: 4, timestamp: 2 });
        return yield* Ref.get(ref);
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(got).toBe(4);
  });
});
