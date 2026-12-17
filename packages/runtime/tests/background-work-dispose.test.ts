/**
 * GH #382: background work (work a run starts but does not wait for) must be
 * joined before the agent runtime closes.
 *
 * The moderate-run memory flush (lifecycle phase memory-flush: session
 * snapshot, semantic extraction, consolidation) used to start with a bare
 * `Effect.forkDaemon` whose handle was dropped. Such a fiber is not
 * interrupted by `ManagedRuntime.dispose()`: it outlives it and runs against
 * closed layers, so `run(); dispose()` lost the flush silently.
 *
 * Now the flush starts through `forkBackground` (core `BackgroundWork`
 * registry), and every agent runtime builds the registry on top of its other
 * layers, so it closes first: when `ReactiveAgent.dispose()` closes the
 * runtime, the registry's close-time finalizer joins the registered work
 * while memory and the EventBus are still open. dispose() adds no join of
 * its own, so an agent that never ran builds nothing at dispose (case f).
 *
 * Cases (a), (b) and (c) are red on the old daemon path: it never registers
 * the flush, so nothing joins it.
 */
import { describe, expect, it } from "bun:test";
import { Context, Deferred, Effect, Layer, ManagedRuntime } from "effect";
import {
  BackgroundWork,
  BackgroundWorkLive,
  EventBus,
  EventBusLive,
  forkBackground,
  makeBackgroundWorkLayer,
} from "@reactive-agents/core";
import { dispatchMemoryFlush } from "../src/engine/phases/memory-flush-dispatch.js";
import { makeExecutionContext } from "../src/testing/index.js";
import { ReactiveAgents } from "../src/builder.js";
import type { ExecutionContext } from "../src/types.js";

class Db extends Context.Tag("Db")<Db, { closed: boolean }>() {}

const DbLive = Layer.scoped(
  Db,
  Effect.acquireRelease(
    Effect.sync((): { closed: boolean } => ({ closed: false })),
    (d) =>
      Effect.sync(() => {
        d.closed = true;
      }),
  ),
);

/** A run that `classifyComplexity` calls moderate: 2 kernel iterations, 1 tool call. */
const moderateArgs = (runMemoryFlush: (ctx: ExecutionContext) => Effect.Effect<ExecutionContext, never>) => ({
  ctx: makeExecutionContext({ iteration: 2 }),
  entropyLog: [],
  toolCallLog: [{}],
  runMemoryFlush,
});

describe("background work is joined before the runtime closes (GH #382)", () => {
  it("(a) a moderate memory flush finishes before the runtime closes its layers", async () => {
    // A registry must exist in the runtime; without one, forkBackground falls
    // back to an unjoined daemon (and the old forkDaemon path is red here).
    const rt = ManagedRuntime.make(BackgroundWorkLive.pipe(Layer.provideMerge(DbLive)));
    let sawClosed: boolean | undefined;
    const flush = (ctx: ExecutionContext) =>
      Effect.gen(function* () {
        yield* Effect.sleep("100 millis");
        const d = yield* Db;
        sawClosed = d.closed;
        return ctx;
      });
    await rt.runPromise(
      Effect.gen(function* () {
        // Resolve Db here and provide it, so the flush needs no context (R = never).
        const db = yield* Db;
        return yield* dispatchMemoryFlush(
          moderateArgs((ctx) => flush(ctx).pipe(Effect.provideService(Db, db))),
        );
      }),
    );
    await rt.dispose();
    // Not a timing assertion: gives an unjoined fiber (the old daemon path)
    // the time to run, so that path shows its real symptom (closed === true).
    await new Promise((r) => setTimeout(r, 300));
    expect(sawClosed).toBe(false);
  }, 15000);

  it("(b) the run's hot path does not wait for the flush", async () => {
    const rt = ManagedRuntime.make(BackgroundWorkLive);
    const gate = await Effect.runPromise(Deferred.make<void>());
    let flushed = false;
    const flush = (ctx: ExecutionContext) =>
      Deferred.await(gate).pipe(
        Effect.map(() => {
          flushed = true;
          return { ...ctx, metadata: { ...ctx.metadata, flushedMarker: true } };
        }),
      );
    const { ctx, size } = await rt.runPromise(
      Effect.gen(function* () {
        const ctx = yield* dispatchMemoryFlush(moderateArgs(flush));
        const bg = yield* BackgroundWork;
        return { ctx, size: yield* bg.size };
      }),
    );
    // dispatchMemoryFlush returned while the flush is still blocked on the gate.
    expect(flushed).toBe(false);
    expect(ctx.metadata.taskComplexity).toBe("moderate");
    expect(ctx.metadata.flushedMarker).toBeUndefined();
    expect(ctx.agentState).toBe("running");
    expect(size).toBe(1);
    // Open the gate so dispose's join finishes the flush (no 30s wait).
    await Effect.runPromise(Deferred.succeed(gate, undefined));
    await rt.dispose();
    expect(flushed).toBe(true);
  }, 15000);

  it("(c) the join at close is bounded: a flush that never ends is interrupted and reported", async () => {
    const rt = ManagedRuntime.make(
      makeBackgroundWorkLayer({ joinTimeoutMs: 50 }).pipe(Layer.provideMerge(EventBusLive)),
    );
    const events: Array<{ site?: string; tag?: string }> = [];
    await rt.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("ErrorSwallowed", (e) => Effect.sync(() => void events.push(e as never)));
        yield* dispatchMemoryFlush(moderateArgs(() => Effect.never));
      }),
    );
    await rt.dispose();
    expect(events.map((e) => e.tag)).toContain("BackgroundWorkTimeout");
  }, 15000);
});

describe("ReactiveAgent.dispose() joins the agent's background work", () => {
  it("(d) dispose() with no background work resolves; the agent runtime carries a registry", async () => {
    const agent = await ReactiveAgents.create()
      .withName("bg-work-none")
      .withTestScenario([{ text: "ok" }])
      .build();
    let size: number | undefined;
    try {
      size = await agent.runtime.runPromise(
        Effect.flatMap(BackgroundWork, (bg) => bg.size),
      );
    } finally {
      await agent.dispose();
    }
    expect(size).toBe(0);
  }, 15000);

  it("(d2) a real moderate run's memory flush lands in the agent's registry and dispose() joins it", async () => {
    // One tool call then the answer: 2 kernel iterations, 1 tool call, which
    // classifyComplexity calls moderate. A memory-flush before-hook blocks the
    // flush on a gate, so run() returning while the gate is shut proves the
    // flush is off the run's hot path; size 1 proves it was registered.
    const gate = await Effect.runPromise(Deferred.make<void>());
    let flushEntered = 0;
    const agent = await ReactiveAgents.create()
      .withName("bg-work-real-run")
      .withProvider("test")
      .withTestScenario([
        { toolCall: { name: "echo-tool", args: { input: "hi" } } },
        { text: "FINAL ANSWER: done" },
      ] as never)
      .withTools({
        tools: [
          {
            definition: {
              name: "echo-tool",
              description: "Echo the input back.",
              parameters: [{ name: "input", type: "string", description: "text", required: true }],
              riskLevel: "low",
              timeoutMs: 5000,
              requiresApproval: false,
              source: "function",
            },
            handler: (args: Record<string, unknown>) => Effect.succeed(String(args.input)),
          },
        ],
      } as never)
      .withHook({
        phase: "memory-flush",
        timing: "before",
        handler: (ctx) =>
          Effect.sync(() => void flushEntered++).pipe(
            // Bounded so a wrong classification (flush on the hot path) fails
            // the size assertion below instead of hanging the test.
            Effect.zipRight(Effect.timeout(Deferred.await(gate), "5 seconds").pipe(Effect.ignore)),
            Effect.as(ctx),
          ),
      })
      .build();
    let size: number | undefined;
    let success: boolean | undefined;
    try {
      // Returns while the gate is shut: the flush is not on the hot path.
      success = (await agent.run("echo hi")).success;
      size = await agent.runtime.runPromise(Effect.flatMap(BackgroundWork, (bg) => bg.size));
      expect(flushEntered).toBe(1);
      await Effect.runPromise(Deferred.succeed(gate, undefined));
    } finally {
      await agent.dispose();
    }
    expect({ success, size }).toEqual({ success: true, size: 1 });
  }, 15000);

  it("(e) background work that dies is joined by dispose(), which resolves and reports it", async () => {
    const SITE = "runtime/tests/background-work-dispose.test.ts:dies";
    const agent = await ReactiveAgents.create()
      .withName("bg-work-dies")
      .withTestScenario([{ text: "ok" }])
      .build();
    const events: Array<{ site?: string; tag?: string }> = [];
    const unsub = await agent.subscribe("ErrorSwallowed", (e) => {
      events.push(e as never);
    });
    // Registered through the agent's runtime, the same context a run's
    // memory flush is forked from.
    await agent.runtime.runPromise(
      forkBackground(SITE, Effect.sleep("50 millis").pipe(Effect.zipRight(Effect.die("flush died")))),
    );
    await agent.dispose();
    unsub();
    // Seen at the instant dispose() resolves: the work was joined, not left behind.
    expect(events.map((e) => e.site)).toContain(SITE);
  }, 15000);

  it("(f) dispose() of an agent that never ran does not build its runtime", async () => {
    // The agent runtime is built lazily, on first use. The background join
    // belongs to the registry layer's close-time finalizer, so an agent that
    // never ran has nothing to join and dispose() must not build its layers
    // just to look for work. A layer built with the runtime counts builds.
    // build() builds the layer stack once outside the agent's ManagedRuntime,
    // so only dispose()'s own builds are compared: the previous explicit join
    // built the ManagedRuntime at dispose (counts went 1 -> 2).
    let builds = 0;
    const agent = await ReactiveAgents.create()
      .withName("bg-work-never-ran")
      .withTestScenario([{ text: "ok" }])
      .withLayers(Layer.effectDiscard(Effect.sync(() => void builds++)))
      .build();
    const beforeDispose = builds;
    await agent.dispose();
    expect(builds - beforeDispose).toBe(0);
  }, 15000);
});
