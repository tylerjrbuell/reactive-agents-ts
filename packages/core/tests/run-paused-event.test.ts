import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { EventBus, EventBusLive } from "../src/index.js";
import type { AgentEvent, AgentEventTag } from "../src/index.js";

type RunPaused = Extract<AgentEvent, { _tag: "RunPaused" }>;

describe("RunPaused event", () => {
  it("is an AgentEvent member for both gates (type level)", () => {
    const tag: AgentEventTag = "RunPaused";
    const approval: AgentEvent = {
      _tag: "RunPaused",
      taskId: "t1",
      agentId: "a1",
      gate: "approval",
      toolName: "file-write",
      iteration: 3,
      durationMs: 120,
      timestamp: 1,
    };
    const interaction: AgentEvent = {
      _tag: "RunPaused",
      taskId: "t1",
      agentId: "a1",
      gate: "interaction",
      interactionKind: "form",
      iteration: 2,
      durationMs: 80,
      timestamp: 2,
      rootRunId: "root",
      parentRunId: "parent",
      depth: 1,
    };
    expect(approval._tag).toBe(tag);
    expect(interaction._tag).toBe(tag);
  });

  it("round-trips through EventBus.on with narrowing", async () => {
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const ref = yield* Ref.make<RunPaused | undefined>(undefined);
        yield* bus.on("RunPaused", (e) => Ref.set(ref, e));
        yield* bus.publish({
          _tag: "RunPaused",
          taskId: "t1",
          agentId: "a1",
          gate: "approval",
          toolName: "shell-execute",
          iteration: 4,
          durationMs: 10,
          timestamp: 3,
        });
        return yield* Ref.get(ref);
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(got?.gate).toBe("approval");
    expect(got?.toolName).toBe("shell-execute");
    expect(got?.iteration).toBe(4);
  });
});
