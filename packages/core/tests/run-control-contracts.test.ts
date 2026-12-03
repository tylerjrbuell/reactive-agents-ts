import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { EventBus, EventBusLive } from "../src/index.js";
import type {
  AgentEvent,
  AgentEventTag,
  RunControlKind,
  RunControllerLike,
  ToolEffectOutcome,
  ToolEffectRecord,
} from "../src/index.js";

type Applied = Extract<AgentEvent, { _tag: "RunControlApplied" }>;

describe("run control contracts", () => {
  it("RunControllerLike.onInterruption is optional and typed (type level)", async () => {
    const bare: RunControllerLike = { checkpoint: async () => undefined };
    expect(bare.onInterruption).toBeUndefined();

    const listeners: Array<(kind: RunControlKind) => void> = [];
    const ctl: RunControllerLike = {
      checkpoint: async () => undefined,
      onInterruption: (listener, opts) => {
        if (opts?.pause === true) listeners.push(listener);
        return () => {
          listeners.length = 0;
        };
      },
    };
    const seen: RunControlKind[] = [];
    const off = ctl.onInterruption?.((k) => seen.push(k), { pause: true });
    listeners.forEach((l) => l("terminate"));
    off?.();
    expect(seen).toEqual(["terminate"]);
    expect(listeners).toHaveLength(0);
  });

  it("tool effects can be interrupted (type level)", () => {
    const outcome: ToolEffectOutcome = { status: "interrupted", kind: "stop" };
    const bare: ToolEffectOutcome = { status: "interrupted" };
    const record: ToolEffectRecord = {
      toolName: "file-write",
      toolCallId: "c1",
      iteration: 2,
      argsJson: "{}",
      status: "interrupted",
      effectId: "fx-t-2-0",
    };
    expect(outcome.status).toBe("interrupted");
    expect(record.status).toBe(bare.status);
  });

  it("RunControlRequested and RunControlApplied are AgentEvent members", async () => {
    const requestedTag: AgentEventTag = "RunControlRequested";
    const requested: AgentEvent = {
      _tag: "RunControlRequested",
      taskId: "t1",
      kind: "pause",
      requestedAt: 100,
    };
    expect(requested._tag).toBe(requestedTag);

    const got = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const ref = yield* Ref.make<Applied | undefined>(undefined);
        yield* bus.on("RunControlApplied", (e) => Ref.set(ref, e));
        yield* bus.publish({
          _tag: "RunControlApplied",
          taskId: "t1",
          kind: "terminate",
          requestedAt: 100,
          appliedAt: 140,
          latencyMs: 40,
        });
        return yield* Ref.get(ref);
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(got?.kind).toBe("terminate");
    expect(got?.latencyMs).toBe(40);
  });
});
