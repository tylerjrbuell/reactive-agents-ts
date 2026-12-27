// Run: bun run repo test packages/core/tests/approval-requested-event.test.ts
import { Effect } from "effect";
import { describe, it, expect } from "bun:test";
import { EventBus, EventBusLive, type AgentEvent, type ApprovalRequestedEvent } from "../src/index.js";

describe("ApprovalRequestedEvent on EventBus (#632)", () => {
  it("publishes and delivers ApprovalRequested events to typed subscribers", async () => {
    const received: ApprovalRequestedEvent[] = [];

    await Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("ApprovalRequested", (ev) =>
        Effect.sync(() => {
          received.push(ev);
        }),
      );

      const event: AgentEvent = {
        _tag: "ApprovalRequested",
        runId: "run-root-1",
        taskId: "run-root-1",
        gateId: "gate-1",
        toolName: "file-write",
        args: { path: "note.txt", content: "hi" },
        subAgent: "worker-a",
        reason: "Write requires human approval",
        timestamp: 1_700_000_000_000,
      };
      yield* bus.publish(event);
    }).pipe(Effect.provide(EventBusLive), Effect.runPromise);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      _tag: "ApprovalRequested",
      runId: "run-root-1",
      taskId: "run-root-1",
      gateId: "gate-1",
      toolName: "file-write",
      subAgent: "worker-a",
    });
  }, 15000);
});
