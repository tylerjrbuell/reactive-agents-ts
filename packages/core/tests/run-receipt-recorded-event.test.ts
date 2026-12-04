import { describe, it, expect } from "bun:test";
import { Effect, Ref } from "effect";
import { EventBus, EventBusLive, computeTrustReceipt } from "../src/index.js";
import type { AgentEvent, AgentEventTag, RunReceiptRecorded } from "../src/index.js";

const receipt = computeTrustReceipt({ toolCalls: [], abstained: false, success: true, modelId: "test", now: 0 });

describe("RunReceiptRecorded event", () => {
  it("is an AgentEvent member with the tag Cortex reads (type level)", () => {
    const tag: AgentEventTag = "RunReceiptRecorded";
    const event: AgentEvent = { _tag: "RunReceiptRecorded", taskId: "t1", agentId: "a1", receipt, timestamp: 1 };
    expect(event._tag).toBe(tag);
  });

  it("round-trips through EventBus.on with narrowing", async () => {
    const got = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        const ref = yield* Ref.make<RunReceiptRecorded | undefined>(undefined);
        yield* bus.on("RunReceiptRecorded", (e) => Ref.set(ref, e));
        yield* bus.publish({ _tag: "RunReceiptRecorded", taskId: "t1", agentId: "a1", receipt, timestamp: 2 });
        return yield* Ref.get(ref);
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(got?.taskId).toBe("t1");
    expect(got?.receipt.verdict).toBe(receipt.verdict);
  });

  it("survives JSON in the shape Cortex's storedReceiptOf reads ({ receipt, redacted? })", () => {
    const event: RunReceiptRecorded = { _tag: "RunReceiptRecorded", taskId: "t1", agentId: "a1", receipt, timestamp: 3 };
    const stored = JSON.parse(JSON.stringify(event)) as { receipt?: { verdict?: unknown }; redacted?: unknown };
    expect(typeof stored.receipt?.verdict).toBe("string");
    expect(stored.redacted).toBeUndefined();
  });
});
