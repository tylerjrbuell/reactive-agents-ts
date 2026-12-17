// Run: bun test packages/core/tests/background-work.test.ts --timeout 15000
//
// GH #382: background work (work a run starts but does not wait for, such as
// the moderate-run memory flush and the learn capability's per-iteration
// write) must be joined before the agent runtime's layers close. These tests
// pin the `BackgroundWork` registry contract in core. Non-blocking behaviour is
// proven with Deferreds, not timings.

import { describe, it, expect } from "bun:test";
import { Context, Deferred, Effect, Layer, ManagedRuntime, Ref } from "effect";
import {
  BackgroundWork,
  BackgroundWorkLive,
  DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS,
  EventBus,
  EventBusLive,
  forkBackground,
  makeBackgroundWorkLayer,
  type AgentEvent,
} from "../src/index.js";

const swallowedOf = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => (event._tag === "ErrorSwallowed" ? [event] : []));

describe("BackgroundWork registry", () => {
  it("exposes a 30s default join timeout", () => {
    expect(DEFAULT_BACKGROUND_JOIN_TIMEOUT_MS).toBe(30_000);
  });

  it("(1) fork returns while the work is blocked; awaitAll joins it and empties the registry", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* BackgroundWork;
        const gate = yield* Deferred.make<void>();
        const done = yield* Ref.make(false);

        yield* registry.fork(
          "test/blocked",
          Deferred.await(gate).pipe(Effect.andThen(Ref.set(done, true))),
        );
        // fork returned although the work is still waiting on the gate.
        const sizeWhileBlocked = yield* registry.size;
        const doneWhileBlocked = yield* Ref.get(done);

        yield* Deferred.succeed(gate, undefined);
        const joined = yield* registry.awaitAll();
        const sizeAfter = yield* registry.size;
        const doneAfter = yield* Ref.get(done);
        return { sizeWhileBlocked, doneWhileBlocked, joined, sizeAfter, doneAfter };
      }).pipe(Effect.provide(BackgroundWorkLive)),
    );

    expect(result.sizeWhileBlocked).toBe(1);
    expect(result.doneWhileBlocked).toBe(false);
    expect(result.joined).toEqual({ timedOut: false, interrupted: 0 });
    expect(result.sizeAfter).toBe(0);
    expect(result.doneAfter).toBe(true);
  }, 15000);

  it("(2) awaitAll with no work returns at once", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* BackgroundWork;
        return yield* registry.awaitAll();
      }).pipe(Effect.provide(BackgroundWorkLive)),
    );
    expect(result).toEqual({ timedOut: false, interrupted: 0 });
  }, 15000);

  it("(3) work that dies publishes ErrorSwallowed with its site and awaitAll does not fail", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((event) => Ref.update(captured, (xs) => [...xs, event]));

        const registry = yield* BackgroundWork;
        yield* registry.fork("test/dies", Effect.die(new TypeError("flush exploded")));
        const joined = yield* registry.awaitAll();
        return { joined, events: yield* Ref.get(captured) };
      }).pipe(Effect.provide(Layer.merge(BackgroundWorkLive, EventBusLive))),
    );

    expect(result.joined).toEqual({ timedOut: false, interrupted: 0 });
    const swallowed = swallowedOf(result.events);
    expect(swallowed).toHaveLength(1);
    expect(swallowed[0]?.site).toBe("test/dies");
    expect(swallowed[0]?.tag).toBe("TypeError");
    expect(swallowed[0]?.message).toContain("flush exploded");
  }, 15000);

  it("(4) stuck work is interrupted after joinTimeoutMs and reported as BackgroundWorkTimeout", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((event) => Ref.update(captured, (xs) => [...xs, event]));

        const registry = yield* BackgroundWork;
        yield* registry.fork("test/stuck", Effect.never);
        const joined = yield* registry.awaitAll();
        const sizeAfter = yield* registry.size;
        return { joined, sizeAfter, events: yield* Ref.get(captured) };
      }).pipe(
        Effect.provide(
          Layer.merge(makeBackgroundWorkLayer({ joinTimeoutMs: 50 }), EventBusLive),
        ),
      ),
    );

    expect(result.joined).toEqual({ timedOut: true, interrupted: 1 });
    expect(result.sizeAfter).toBe(0);
    const swallowed = swallowedOf(result.events);
    // The interrupt of the stuck work is not itself reported; only the timeout is.
    expect(swallowed).toHaveLength(1);
    expect(swallowed[0]?.tag).toBe("BackgroundWorkTimeout");
    expect(swallowed[0]?.site).toBe("core/services/background-work.ts:awaitAll");
    expect(swallowed[0]?.message).toContain("1");
    expect(swallowed[0]?.message).toContain("50");
  }, 15000);

  it("(5) GH #382: disposing the runtime joins background work before a scoped dependency closes", async () => {
    interface DbState {
      closed: boolean;
    }
    class Db extends Context.Tag("test/Db")<Db, DbState>() {}
    const DbLive = Layer.scoped(
      Db,
      Effect.acquireRelease(
        Effect.sync((): DbState => ({ closed: false })),
        (state) =>
          Effect.sync(() => {
            state.closed = true;
          }),
      ),
    );
    // Registry built after Db, so it is released (and joins its work) first.
    const runtime = ManagedRuntime.make(makeBackgroundWorkLayer().pipe(Layer.provideMerge(DbLive)));

    const seen = await Effect.runPromise(Ref.make<"unset" | boolean>("unset"));
    await runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db;
        yield* forkBackground(
          "test/flush",
          Effect.sleep("100 millis").pipe(Effect.andThen(Ref.set(seen, db.closed))),
        );
      }),
    );
    await runtime.dispose();

    expect(await Effect.runPromise(Ref.get(seen))).toBe(false);
  }, 15000);

  it("dispose-time join timeout is reported on the EventBus the registry was built on", async () => {
    const runtime = ManagedRuntime.make(
      makeBackgroundWorkLayer({ joinTimeoutMs: 50 }).pipe(Layer.provideMerge(EventBusLive)),
    );
    const captured = await Effect.runPromise(Ref.make<AgentEvent[]>([]));
    await runtime.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((event) => Ref.update(captured, (xs) => [...xs, event]));
        yield* forkBackground("test/stuck-at-dispose", Effect.never);
      }),
    );
    await runtime.dispose();

    const swallowed = swallowedOf(await Effect.runPromise(Ref.get(captured)));
    expect(swallowed).toHaveLength(1);
    expect(swallowed[0]?.tag).toBe("BackgroundWorkTimeout");
    expect(swallowed[0]?.site).toBe("core/services/background-work.ts:awaitAll");
  }, 15000);

  it("work forked from an uninterruptible region can still be interrupted on timeout", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* BackgroundWork;
        yield* Effect.uninterruptible(registry.fork("test/stuck-uninterruptible", Effect.never));
        return yield* registry.awaitAll(50);
      }).pipe(Effect.provide(BackgroundWorkLive)),
    );
    expect(result).toEqual({ timedOut: true, interrupted: 1 });
  }, 15000);

  it("(6) forkBackground without a registry still runs the work (fallback)", async () => {
    const value = await Effect.runPromise(
      Effect.gen(function* () {
        const done = yield* Deferred.make<number>();
        yield* forkBackground("test/fallback", Deferred.succeed(done, 7));
        return yield* Deferred.await(done);
      }),
    );
    expect(value).toBe(7);
  }, 15000);

  it("forkBackground registers the work when a registry is provided", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* BackgroundWork;
        const gate = yield* Deferred.make<void>();
        yield* forkBackground("test/registered", Deferred.await(gate));
        const sizeWhileBlocked = yield* registry.size;
        yield* Deferred.succeed(gate, undefined);
        const joined = yield* registry.awaitAll();
        return { sizeWhileBlocked, joined };
      }).pipe(Effect.provide(BackgroundWorkLive)),
    );
    expect(result.sizeWhileBlocked).toBe(1);
    expect(result.joined).toEqual({ timedOut: false, interrupted: 0 });
  }, 15000);
});
