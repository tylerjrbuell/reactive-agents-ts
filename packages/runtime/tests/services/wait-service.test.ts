import { describe, it, expect } from "bun:test";
import { Duration, Effect, Fiber, Layer, TestClock, TestContext } from "effect";
import { RunStoreLive } from "../../src/services/run-store.js";
import { WaitService, WaitServiceLive } from "../../src/services/wait-service.js";

const makeTestLayer = () => {
  const storeLayer = RunStoreLive(":memory:");
  const waitLayer = WaitServiceLive.pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(TestContext.TestContext, storeLayer, waitLayer);
};

describe("WaitService — unified durable event-or-deadline waits (TestClock driven)", () => {
  it("resolves with event when delivered before deadline", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waits = yield* WaitService;

        const waiter = yield* Effect.fork(
          waits.awaitWait({
            waitId: "wait-1",
            dedupKey: "dedup-pr-42-ci",
            eventName: "ci.completed",
            entityKey: "repo#42",
            workItemId: "wi-42",
            runId: "run-42",
            timeoutMs: 30_000,
          }),
        );

        yield* TestClock.adjust(Duration.seconds(5));

        const delivered = yield* waits.deliverEvent({
          waitId: "wait-1",
          payload: { conclusion: "success" },
          wakeupId: "wake-ci-1",
        });

        const awaited = yield* Fiber.join(waiter);
        const persisted = yield* waits.getWait("wait-1");
        return { delivered, awaited, persisted };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.delivered.delivered).toBe(true);
    expect(result.delivered.alreadyResolved).toBe(false);
    expect(result.awaited.outcome).toBe("event");
    expect(result.awaited.payload).toEqual({ conclusion: "success" });
    expect(result.awaited.wait.status).toBe("resolved_event");
    expect(result.awaited.wait.wakeupId).toBe("wake-ci-1");
    expect(result.persisted?.status).toBe("resolved_event");
  });

  it("resolves with deadline when TestClock advances past deadline without an event", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waits = yield* WaitService;

        const waiter = yield* Effect.fork(
          waits.awaitWait({
            waitId: "wait-timeout",
            dedupKey: "dedup-timeout-1",
            eventName: "approval.reply",
            timeoutMs: 10_000,
          }),
        );

        yield* TestClock.adjust(Duration.millis(10_000));
        const awaited = yield* Fiber.join(waiter);
        const persisted = yield* waits.getWait("wait-timeout");
        return { awaited, persisted };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.awaited.outcome).toBe("deadline");
    expect(result.awaited.wait.status).toBe("resolved_deadline");
    expect(result.persisted?.status).toBe("resolved_deadline");
  });

  it("enforces at-most-once wakeup delivery on duplicate deliverEvent calls", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waits = yield* WaitService;

        const waiter = yield* Effect.fork(
          waits.awaitWait({
            waitId: "wait-dedup-event",
            dedupKey: "dedup-once-1",
            eventName: "webhook.ping",
            timeoutMs: 60_000,
          }),
        );

        yield* TestClock.adjust(Duration.millis(100));

        const first = yield* waits.deliverEvent({
          waitId: "wait-dedup-event",
          payload: { seq: 1 },
          wakeupId: "wake-1",
        });
        const secondByWaitId = yield* waits.deliverEvent({
          waitId: "wait-dedup-event",
          payload: { seq: 2 },
          wakeupId: "wake-2",
        });
        const thirdByDedupKey = yield* waits.deliverEvent({
          dedupKey: "dedup-once-1",
          payload: { seq: 3 },
          wakeupId: "wake-3",
        });

        const awaited = yield* Fiber.join(waiter);
        return { first, secondByWaitId, thirdByDedupKey, awaited };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.first.delivered).toBe(true);
    expect(result.first.alreadyResolved).toBe(false);
    expect(result.secondByWaitId.delivered).toBe(false);
    expect(result.secondByWaitId.alreadyResolved).toBe(true);
    expect(result.thirdByDedupKey.delivered).toBe(false);
    expect(result.thirdByDedupKey.alreadyResolved).toBe(true);
    expect(result.awaited.payload).toEqual({ seq: 1 });
    expect(result.awaited.wait.wakeupId).toBe("wake-1");
  });

  it("reuses existing wait on duplicate awaitWait with same dedupKey and replays resolved outcome immediately", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waits = yield* WaitService;

        const f1 = yield* Effect.fork(
          waits.awaitWait({
            waitId: "wait-orig",
            dedupKey: "dedup-shared-key",
            eventName: "build.done",
            timeoutMs: 20_000,
          }),
        );
        yield* TestClock.adjust(Duration.millis(50));

        // Second concurrent caller with the same dedupKey shares the same durable row
        const f2 = yield* Effect.fork(
          waits.awaitWait({
            waitId: "wait-ignored-duplicate-id",
            dedupKey: "dedup-shared-key",
            eventName: "build.done",
            timeoutMs: 20_000,
          }),
        );
        yield* TestClock.adjust(Duration.millis(50));

        yield* waits.deliverEvent({
          dedupKey: "dedup-shared-key",
          payload: { ok: true },
          wakeupId: "wake-shared",
        });

        const r1 = yield* Fiber.join(f1);
        const r2 = yield* Fiber.join(f2);

        // Subsequent replay after resolution returns immediately without waiting
        const r3 = yield* waits.awaitWait({
          dedupKey: "dedup-shared-key",
          eventName: "build.done",
          timeoutMs: 20_000,
        });

        const all = yield* waits.listWaits({ eventName: "build.done" });
        return { r1, r2, r3, all };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.r1.wait.waitId).toBe("wait-orig");
    expect(result.r2.wait.waitId).toBe("wait-orig");
    expect(result.r3.wait.waitId).toBe("wait-orig");
    expect(result.r3.outcome).toBe("event");
    expect(result.r3.payload).toEqual({ ok: true });
    expect(result.all).toHaveLength(1);
  });

  it("supports pre-settled durable replay when event is delivered before awaitWait", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waits = yield* WaitService;

        const reg = yield* waits.registerWait({
          waitId: "wait-presettled",
          dedupKey: "dedup-presettled",
          eventName: "payment.confirmed",
          timeoutMs: 60_000,
        });

        const delivery = yield* waits.deliverEvent({
          dedupKey: "dedup-presettled",
          payload: { receipt: "rcpt-99" },
          wakeupId: "wake-pre",
        });

        // Calling awaitWait after event delivery returns immediately without advancing TestClock
        const awaited = yield* waits.awaitWait({
          dedupKey: "dedup-presettled",
          eventName: "payment.confirmed",
          timeoutMs: 60_000,
        });

        return { reg, delivery, awaited };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.reg.created).toBe(true);
    expect(result.delivery.delivered).toBe(true);
    expect(result.awaited.outcome).toBe("event");
    expect(result.awaited.payload).toEqual({ receipt: "rcpt-99" });
  });

  it("cancels a pending wait, wakes blocked waiters with cancelled, and reports typed errors", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waits = yield* WaitService;

        const waiter = yield* Effect.fork(
          waits.awaitWait({
            waitId: "wait-cancel-1",
            dedupKey: "dedup-cancel-1",
            eventName: "human.decision",
            workItemId: "wi-cancel",
            timeoutMs: 60_000,
          }),
        );

        yield* TestClock.adjust(Duration.seconds(1));
        const c1 = yield* waits.cancelWait("wait-cancel-1");
        const c2 = yield* waits.cancelWait("wait-cancel-1");
        const awaited = yield* Fiber.join(waiter);

        const missingErr = yield* Effect.flip(waits.cancelWait("wait-does-not-exist"));
        const invalidErr = yield* Effect.flip(
          waits.awaitWait({
            dedupKey: "dedup-no-deadline",
            eventName: "x",
          }),
        );

        const byDedup = yield* waits.getWaitByDedupKey("dedup-cancel-1");
        const cancelledList = yield* waits.listWaits({
          status: "cancelled",
          workItemId: "wi-cancel",
        });

        return { c1, c2, awaited, missingErr, invalidErr, byDedup, cancelledList };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.c1.cancelled).toBe(true);
    expect(result.c2.cancelled).toBe(false);
    expect(result.c2.alreadyResolved).toBe(true);
    expect(result.awaited.outcome).toBe("cancelled");
    expect(result.awaited.wait.status).toBe("cancelled");
    expect(result.missingErr._tag).toBe("WaitNotFoundError");
    expect(result.invalidErr._tag).toBe("WaitValidationError");
    expect(result.byDedup?.waitId).toBe("wait-cancel-1");
    expect(result.cancelledList).toHaveLength(1);
  });
});
