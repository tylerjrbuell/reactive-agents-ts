import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { EventBus, EventBusLive } from "../src/index.js";
import type { AgentEvent, AgentEventTag, RunControllerLike, SteeringMessage, UnconsumedSteering } from "../src/index.js";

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
