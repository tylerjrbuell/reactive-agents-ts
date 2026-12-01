import { describe, expect, test } from "bun:test";
import { Effect, TestClock, TestContext } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import type { ChannelAdapter } from "../../src/adapter.js";
import { TelegramChannelAdapter } from "../../src/adapters/telegram.js";
import { channelError } from "../../src/errors.js";
import { MAX_MODEL_ACK_CHARS, type AckPortResult, pickAckText, resolveAck, sanitizeAckText, stripSentNarration } from "../../src/routing/ack.js";
import { makeMemoryLeases } from "../../src/routing/lease.js";
import { makeRouteMeter } from "../../src/routing/meter.js";
import { createChannelRouter, type ChannelRouterOptions } from "../../src/routing/router.js";
import type { AgentResolver, RouteSpecInput } from "../../src/routing/types.js";
import { validateRoutes } from "../../src/routing/validate.js";
import { FAKE_TOKEN, makeFakeTelegram } from "../conformance/telegram.fake.js";
import { env, makeScriptedAdapter } from "./scripted.js";

/** Let forked fibers run: the TestClock never advances on its own. */
const settle = Effect.repeatN(Effect.yieldNow(), 40);
const advance = (ms: number) => Effect.zipRight(TestClock.adjust(ms), settle);

const route = (over: Partial<RouteSpecInput> = {}): RouteSpecInput => ({
  id: "r1",
  match: { channelId: "chan" },
  target: { agentId: "agent" },
  allow: ["scripted:alice"],
  ...over,
});
/** The fixed-text source (the default source is `narration`). */
const canned = { source: "canned" } as const;

/** An agent whose turn takes `ms` of (test) time, then answers "final". */
const slowAgent = (ms: number): AgentResolver => ({
  open: () =>
    Effect.succeed({
      send: () => Effect.zipRight(Effect.sleep(ms), Effect.succeed({ text: "final" })),
      close: Effect.void,
    }),
});

/** A scripted adapter with a typing capability, optionally failing a given outbound text. */
const withTyping = (failText?: string) => {
  const inner = makeScriptedAdapter({ id: "chan" });
  const pulses: string[] = [];
  const adapter: ChannelAdapter = {
    ...inner,
    sendTyping: (c) => Effect.sync(() => void pulses.push(c.channelId)),
    send: (m) =>
      failText !== undefined && m.text === failText
        ? Effect.fail(channelError("chan", "network", { message: "ack send failed" }))
        : inner.send(m),
  };
  return { inner, adapter, pulses, texts: () => inner.sends.map((s) => s.text) };
};

const runRouter = <A>(
  opts: Omit<ChannelRouterOptions, "leases">,
  body: Effect.Effect<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.zipRight(createChannelRouter({ ...opts, leases: makeMemoryLeases() }), body),
    ).pipe(Effect.provide(TestContext.TestContext)),
  );

describe("route ack", () => {
  test("a quick turn gets no ack message; typing started at once", async () => {
    const t = withTyping();
    await runRouter(
      { channels: [t.adapter], routes: [route({ ack: canned })], agents: slowAgent(1000) },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* settle;
        expect(t.pulses.length).toBe(1);
        yield* advance(1000);
        expect(t.texts()).toEqual(["final"]);
        yield* advance(20_000);
        expect(t.texts()).toEqual(["final"]);
        expect(t.pulses.length).toBe(1);
      }),
    );
  });

  test("a slow turn sends exactly one ack, then the final reply, in order; typing repeats then stops", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [route({ ack: canned })],
        agents: slowAgent(10_000),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* settle;
        expect(t.pulses.length).toBe(1);
        yield* advance(3999);
        expect(t.texts()).toEqual([]);
        yield* advance(1);
        expect(t.texts()).toEqual(["On it..."]);
        expect(t.pulses.length).toBe(2);
        yield* advance(6000);
        expect(t.texts()).toEqual(["On it...", "final"]);
        const pulsesAtReply = t.pulses.length;
        yield* advance(30_000);
        expect(t.pulses.length).toBe(pulsesAtReply);
        expect(t.texts()).toEqual(["On it...", "final"]);
        expect(events.filter((e) => e._tag === "ChannelTurnAcknowledged").length).toBe(1);
      }),
    );
  });

  test("afterMs and text are configurable; typing:false skips the indicator", async () => {
    const t = withTyping();
    await runRouter(
      {
        channels: [t.adapter],
        routes: [route({ ack: { ...canned, afterMs: 500, text: "Working", typing: false } })],
        agents: slowAgent(5000),
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(500);
        expect(t.texts()).toEqual(["Working"]);
        expect(t.pulses.length).toBe(0);
      }),
    );
  });

  test("a failing ack send never fails the turn", async () => {
    const t = withTyping("On it...");
    await runRouter(
      { channels: [t.adapter], routes: [route({ ack: canned })], agents: slowAgent(8000) },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4000);
        expect(t.texts()).toEqual([]);
        yield* advance(4000);
        expect(t.texts()).toEqual(["final"]);
      }),
    );
  });

  test("ack:false and an absent ack do nothing", async () => {
    for (const ack of [false as const, undefined]) {
      const t = withTyping();
      await runRouter(
        { channels: [t.adapter], routes: [route(ack === undefined ? {} : { ack })], agents: slowAgent(9000) },
        Effect.gen(function* () {
          t.inner.push(env());
          yield* advance(8000);
          expect(t.texts()).toEqual([]);
          expect(t.pulses.length).toBe(0);
          yield* advance(1000);
          expect(t.texts()).toEqual(["final"]);
        }),
      );
    }
  });

  test("a denied sender gets no ack and no typing", async () => {
    const t = withTyping();
    await runRouter(
      { channels: [t.adapter], routes: [route({ ack: canned })], agents: slowAgent(9000) },
      Effect.gen(function* () {
        t.inner.push(env({ userId: "mallory" }));
        yield* advance(10_000);
        expect(t.texts()).toEqual([]);
        expect(t.pulses.length).toBe(0);
      }),
    );
  });

  test("a meter-refused turn gets no ack and no typing", async () => {
    const t = withTyping();
    await runRouter(
      {
        channels: [t.adapter],
        routes: [route({ ack: {}, maxCostPerDayUsd: 1 })],
        agents: slowAgent(9000),
        meter: makeRouteMeter({ reserveUsd: 5 }),
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(10_000);
        expect(t.texts()).toEqual([]);
        expect(t.pulses.length).toBe(0);
      }),
    );
  });

  test("an adapter without sendTyping still gets the ack message", async () => {
    const inner = makeScriptedAdapter({ id: "chan" });
    await runRouter(
      { channels: [inner], routes: [route({ ack: canned })], agents: slowAgent(6000) },
      Effect.gen(function* () {
        inner.push(env());
        yield* advance(4000);
        expect(inner.sends.map((s) => s.text)).toEqual(["On it..."]);
      }),
    );
  });
});

/** Agent that pushes narration `narrate` ms into a `ms` turn; `acknowledge` is the optional model port. */
const modelAgent = (opts: {
  ms: number;
  narrate?: ReadonlyArray<{ at: number; text: string }>;
  acknowledge?: () => Effect.Effect<AckPortResult, never>;
  calls?: { ack: number; history: string[] };
  /** Final answer text. Default "final". */
  answer?: string;
}): AgentResolver => ({
  open: () =>
    Effect.succeed({
      send: (turn) =>
        Effect.gen(function* () {
          let at = 0;
          for (const n of opts.narrate ?? []) {
            yield* Effect.sleep(n.at - at);
            at = n.at;
            turn.onProgress?.(n.text);
          }
          yield* Effect.sleep(opts.ms - at);
          opts.calls?.history.push("final");
          return { text: opts.answer ?? "final" };
        }),
      ...(opts.acknowledge
        ? {
            acknowledge: () => {
              if (opts.calls) opts.calls.ack += 1;
              return opts.acknowledge!();
            },
          }
        : {}),
      close: Effect.void,
    }),
});

describe("route ack: source model", () => {
  const modelRoute = (ack: object = {}) => route({ ack: { source: "model", ...ack } as RouteSpecInput["ack"] });
  const ackEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { _tag: "ChannelTurnAcknowledged" }> => e._tag === "ChannelTurnAcknowledged");

  test("narration produced before afterMs is the ack, sent at afterMs, not earlier", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    const calls = { ack: 0, history: [] as string[] };
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute()],
        agents: modelAgent({
          ms: 10_000,
          narrate: [{ at: 1000, text: "**Looking** up the *weather*" }],
          acknowledge: () => Effect.succeed("port text"),
          calls,
        }),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(3999);
        expect(t.texts()).toEqual([]);
        yield* advance(1);
        expect(t.texts()).toEqual(["Looking up the weather"]);
        expect(calls.ack).toBe(1); // prefetched at turn start; narration still wins
        yield* advance(6000);
        expect(t.texts()).toEqual(["Looking up the weather", "final"]);
        expect(ackEvents(events).map((e) => e.source)).toEqual(["narration"]);
      }),
    );
  });

  test("no narration: the acknowledge port text is the ack", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute()],
        agents: modelAgent({ ms: 10_000, acknowledge: () => Effect.succeed("One moment, checking.") }),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4000);
        expect(t.texts()).toEqual(["One moment, checking."]);
        yield* advance(6000);
        expect(t.texts()).toEqual(["One moment, checking.", "final"]);
        expect(ackEvents(events).map((e) => e.source)).toEqual(["model"]);
      }),
    );
  });

  test("port slower than modelTimeoutMs falls back to canned", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute({ modelTimeoutMs: 500 })],
        agents: modelAgent({ ms: 10_000, acknowledge: () => Effect.zipRight(Effect.sleep(5000), Effect.succeed("late")) }),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4000);
        expect(t.texts()).toEqual([]);
        yield* advance(500);
        expect(t.texts()).toEqual(["On it..."]);
        yield* advance(6000);
        expect(t.texts()).toEqual(["On it...", "final"]);
        expect(ackEvents(events).map((e) => e.source)).toEqual(["canned"]);
      }),
    );
  });

  test("port defect or empty text falls back to canned", async () => {
    for (const acknowledge of [() => Effect.die("boom") as Effect.Effect<string, never>, () => Effect.succeed("  **  ")]) {
      const t = withTyping();
      await runRouter(
        { channels: [t.adapter], routes: [modelRoute()], agents: modelAgent({ ms: 8000, acknowledge }) },
        Effect.gen(function* () {
          t.inner.push(env());
          yield* advance(4000);
          expect(t.texts()).toEqual(["On it..."]);
          yield* advance(4000);
          expect(t.texts()).toEqual(["On it...", "final"]);
        }),
      );
    }
  });

  test("each fallback reason surfaces as ackFallbackReason; model success and canned routes carry none", async () => {
    const cases: ReadonlyArray<{ name: string; ack?: object; port: () => Effect.Effect<AckPortResult, never>; reason: string | undefined; source: string }> = [
      { name: "timeout", ack: { modelTimeoutMs: 500 }, port: () => Effect.zipRight(Effect.sleep(5000), Effect.succeed("late")), reason: "timeout", source: "canned" },
      { name: "defect", port: () => Effect.die("boom") as Effect.Effect<string, never>, reason: "error", source: "canned" },
      { name: "port error", port: () => Effect.succeed({ text: "", fallbackReason: "error" as const }), reason: "error", source: "canned" },
      { name: "thinking_only", port: () => Effect.succeed({ text: "", fallbackReason: "thinking_only" as const }), reason: "thinking_only", source: "canned" },
      { name: "empty object", port: () => Effect.succeed({ text: "", fallbackReason: "empty" as const }), reason: "empty", source: "canned" },
      { name: "empty string", port: () => Effect.succeed(""), reason: "empty", source: "canned" },
      { name: "sanitized to nothing", port: () => Effect.succeed("  **  "), reason: "empty", source: "canned" },
      { name: "success object", port: () => Effect.succeed({ text: "Checking now." }), reason: undefined, source: "model" },
      { name: "success string", port: () => Effect.succeed("Checking now."), reason: undefined, source: "model" },
    ];
    for (const c of cases) {
      const t = withTyping();
      const events: AgentEvent[] = [];
      await runRouter(
        {
          channels: [t.adapter],
          routes: [modelRoute(c.ack)],
          agents: modelAgent({ ms: 10_000, acknowledge: c.port }),
          eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
        },
        Effect.gen(function* () {
          t.inner.push(env());
          yield* advance(5000);
          const [e] = ackEvents(events);
          expect(e?.source, c.name).toBe(c.source);
          expect(e?.ackFallbackReason, c.name).toBe(c.reason);
          expect("ackFallbackReason" in (e ?? {}), c.name).toBe(c.reason !== undefined);
        }),
      );
    }
  });

  test("event text is the ack actually sent, per source; fallback carries the canned text, never the inbound message", async () => {
    const inbound = "please check the weather";
    const cases: ReadonlyArray<{ name: string; route: RouteSpecInput; agent: Parameters<typeof modelAgent>[0]; at: number; source: string; text: string }> = [
      { name: "canned", route: route({ ack: { ...canned, text: "Working" } }), agent: { ms: 10_000 }, at: 4000, source: "canned", text: "Working" },
      { name: "model", route: modelRoute(), agent: { ms: 10_000, acknowledge: () => Effect.succeed("**One** moment.") }, at: 4000, source: "model", text: "One moment." },
      { name: "model route, narration", route: modelRoute(), agent: { ms: 10_000, narrate: [{ at: 1000, text: "*Looking* it up" }] }, at: 4000, source: "narration", text: "Looking it up" },
      { name: "narration source", route: route({ ack: {} }), agent: { ms: 10_000, narrate: [{ at: 1000, text: "**Checking** now." }] }, at: 1000, source: "narration", text: "Checking now." },
      { name: "fallback", route: modelRoute({ text: "Hang on" }), agent: { ms: 10_000, acknowledge: () => Effect.succeed({ text: "", fallbackReason: "thinking_only" as const }) }, at: 4000, source: "canned", text: "Hang on" },
    ];
    for (const c of cases) {
      const t = withTyping();
      const events: AgentEvent[] = [];
      await runRouter(
        {
          channels: [t.adapter],
          routes: [c.route],
          agents: modelAgent(c.agent),
          eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
        },
        Effect.gen(function* () {
          t.inner.push(env({ text: inbound }));
          yield* advance(c.at);
          const [e] = ackEvents(events);
          expect(e?.source, c.name).toBe(c.source);
          expect(e?.text, c.name).toBe(c.text);
          expect(t.texts()[0], c.name).toBe(c.text); // the event names what the sender actually got
          expect(e?.text, c.name).not.toBe(inbound);
        }),
      );
    }
  });

  test("narration and canned-source routes carry no ackFallbackReason", async () => {
    for (const mode of ["narration", "canned"] as const) {
      const t = withTyping();
      const events: AgentEvent[] = [];
      await runRouter(
        {
          channels: [t.adapter],
          routes: [mode === "canned" ? route({ ack: canned }) : modelRoute()],
          agents: modelAgent({ ms: 10_000, narrate: [{ at: 1000, text: "Looking" }], acknowledge: () => Effect.succeed("") }),
          eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
        },
        Effect.gen(function* () {
          t.inner.push(env());
          yield* advance(4000);
          const [e] = ackEvents(events);
          expect(e?.source).toBe(mode);
          expect("ackFallbackReason" in (e ?? {})).toBe(false);
        }),
      );
    }
  });

  test("no narration and no port: canned", async () => {
    const t = withTyping();
    await runRouter(
      { channels: [t.adapter], routes: [modelRoute()], agents: slowAgent(8000) },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4000);
        expect(t.texts()).toEqual(["On it..."]);
      }),
    );
  });

  test("source canned ignores narration and the port", async () => {
    const t = withTyping();
    const calls = { ack: 0, history: [] as string[] };
    await runRouter(
      {
        channels: [t.adapter],
        routes: [route({ ack: canned })],
        agents: modelAgent({ ms: 8000, narrate: [{ at: 100, text: "narrated" }], acknowledge: () => Effect.succeed("port"), calls }),
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4000);
        expect(t.texts()).toEqual(["On it..."]);
        expect(calls.ack).toBe(0);
      }),
    );
  });

  test("narration after the ack went out is dropped: still exactly one ack; quick turn gets none", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute()],
        agents: modelAgent({ ms: 10_000, narrate: [{ at: 6000, text: "too late" }] }),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4000);
        yield* advance(6000);
        expect(t.texts()).toEqual(["On it...", "final"]);
        expect(ackEvents(events).length).toBe(1);
      }),
    );
    const quick = withTyping();
    await runRouter(
      {
        channels: [quick.adapter],
        routes: [modelRoute()],
        agents: modelAgent({ ms: 1000, narrate: [{ at: 500, text: "hi" }], acknowledge: () => Effect.succeed("port") }),
      },
      Effect.gen(function* () {
        quick.inner.push(env());
        yield* advance(20_000);
        expect(quick.texts()).toEqual(["final"]);
      }),
    );
  });

  test("prefetch: a 5s port with afterMs 4000 / timeout 3000 is the model ack, sent at 5000", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute({ modelTimeoutMs: 3000 })],
        agents: modelAgent({ ms: 20_000, acknowledge: () => Effect.zipRight(Effect.sleep(5000), Effect.succeed("Warm now.")) }),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(4999);
        expect(t.texts()).toEqual([]);
        yield* advance(1);
        expect(t.texts()).toEqual(["Warm now."]);
        expect(ackEvents(events).map((e) => [e.source, e.ackFallbackReason])).toEqual([["model", undefined]]);
        expect(ackEvents(events).map((e) => e.ackLatencyMs)).toEqual([5000]);
      }),
    );
  });

  test("ackLatencyMs: success reports the port duration, timeout the bound from port start, narration/canned omit it", async () => {
    const latencies = async (opts: { acknowledge?: () => Effect.Effect<AckPortResult>; narrate?: boolean; source?: "canned" }) => {
      const t = withTyping();
      const events: AgentEvent[] = [];
      await runRouter(
        {
          channels: [t.adapter],
          routes: [opts.source === "canned" ? route({ ack: canned }) : modelRoute({ modelTimeoutMs: 3000 })],
          agents: modelAgent({
            ms: 30_000,
            ...(opts.narrate ? { narrate: [{ at: 1000, text: "Looking now." }] } : {}),
            ...(opts.acknowledge ? { acknowledge: opts.acknowledge } : {}),
          }),
          eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
        },
        Effect.gen(function* () {
          t.inner.push(env());
          yield* advance(8000);
        }),
      );
      return ackEvents(events).map((e) => [e.source, e.ackLatencyMs]);
    };
    expect(await latencies({ acknowledge: () => Effect.zipRight(Effect.sleep(1200), Effect.succeed("Quick.")) })).toEqual([["model", 1200]]);
    expect(await latencies({ acknowledge: () => Effect.zipRight(Effect.sleep(20_000), Effect.succeed("late")) })).toEqual([["canned", 7000]]);
    expect(await latencies({ narrate: true, acknowledge: () => Effect.succeed("unused") })).toEqual([["narration", undefined]]);
    expect(await latencies({ source: "canned", acknowledge: () => Effect.succeed("unused") })).toEqual([["canned", undefined]]);
  });

  test("prefetch: a 20s port falls back to canned with timeout at afterMs + modelTimeoutMs", async () => {
    const t = withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute({ modelTimeoutMs: 3000 })],
        agents: modelAgent({ ms: 30_000, acknowledge: () => Effect.zipRight(Effect.sleep(20_000), Effect.succeed("late")) }),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(6999);
        expect(t.texts()).toEqual([]);
        yield* advance(1);
        expect(t.texts()).toEqual(["On it..."]);
        expect(ackEvents(events).map((e) => [e.source, e.ackFallbackReason])).toEqual([["canned", "timeout"]]);
      }),
    );
  });

  test("prefetch: a turn that ends before afterMs sends no ack and cancels the port call", async () => {
    const t = withTyping();
    let finished = false;
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute()],
        agents: modelAgent({
          ms: 1000,
          acknowledge: () => Effect.zipRight(Effect.sleep(3000), Effect.sync(() => ((finished = true), "late"))),
        }),
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(30_000);
        expect(t.texts()).toEqual(["final"]);
        expect(finished).toBe(false);
      }),
    );
  });

  test("a port that outlives the turn is interrupted: no ack after the final reply", async () => {
    const t = withTyping();
    await runRouter(
      {
        channels: [t.adapter],
        routes: [modelRoute({ modelTimeoutMs: 10_000 })],
        agents: modelAgent({ ms: 5000, acknowledge: () => Effect.zipRight(Effect.sleep(8000), Effect.succeed("late")) }),
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(5000);
        yield* advance(20_000);
        expect(t.texts()).toEqual(["final"]);
      }),
    );
  });

  test("the ack is not agent history: the router never writes it through the session", async () => {
    const t = withTyping();
    const sent: string[] = [];
    const agents: AgentResolver = {
      open: () =>
        Effect.succeed({
          send: (turn) => Effect.zipRight(Effect.sleep(8000), Effect.sync(() => (sent.push(turn.text), { text: "final" }))),
          acknowledge: () => Effect.succeed("model ack"),
          close: Effect.void,
        }),
    };
    await runRouter(
      { channels: [t.adapter], routes: [modelRoute()], agents },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* advance(8000);
        expect(t.texts()).toEqual(["model ack", "final"]);
        expect(sent.length).toBe(1);
      }),
    );
  });
});

describe("route ack: source narration (the default)", () => {
  const ackEvents = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { _tag: "ChannelTurnAcknowledged" }> => e._tag === "ChannelTurnAcknowledged");
  const run = async (opts: {
    agent: Parameters<typeof modelAgent>[0];
    ack?: RouteSpecInput["ack"];
    t?: ReturnType<typeof withTyping> & { adapter: ChannelAdapter };
    body: (t: ReturnType<typeof withTyping>, events: AgentEvent[]) => Effect.Effect<void>;
  }) => {
    const t = opts.t ?? withTyping();
    const events: AgentEvent[] = [];
    await runRouter(
      {
        channels: [t.adapter],
        routes: [route({ ack: opts.ack ?? {} })],
        agents: modelAgent(opts.agent),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* opts.body(t, events);
      }),
    );
  };

  test("first narration is forwarded at once, exactly once; later narration dropped; no model side call", async () => {
    const calls = { ack: 0, history: [] as string[] };
    await run({
      agent: {
        ms: 30_000, // runs past afterMs (20 s): the canned line must not follow the narration
        narrate: [{ at: 1000, text: "**Checking** the weather." }, { at: 3000, text: "Now the forecast." }],
        acknowledge: () => Effect.succeed("port text"),
        calls,
      },
      body: (t, events) =>
        Effect.gen(function* () {
          yield* settle;
          expect(t.pulses.length).toBe(1); // typing at once
          yield* advance(999);
          expect(t.texts()).toEqual([]);
          yield* advance(1);
          expect(t.texts()).toEqual(["Checking the weather."]);
          yield* advance(24_000);
          expect(t.texts()).toEqual(["Checking the weather."]);
          yield* advance(5000);
          expect(t.texts()).toEqual(["Checking the weather.", "final"]);
          yield* advance(30_000);
          expect(t.texts()).toEqual(["Checking the weather.", "final"]);
          expect(calls.ack).toBe(0);
          expect(ackEvents(events).map((e) => [e.source, e.ackLatencyMs, e.ackFallbackReason])).toEqual([["narration", undefined, undefined]]);
        }),
    });
  });

  test("the final answer never repeats the forwarded narration", async () => {
    for (const [answer, expected] of [
      ["Checking the weather.", ["Checking the weather."]],
      ["Checking the weather.\n\nIt is sunny.", ["Checking the weather.", "It is sunny."]],
      ["It is sunny.", ["Checking the weather.", "It is sunny."]],
    ] as const) {
      await run({
        agent: { ms: 5000, narrate: [{ at: 1000, text: "Checking the weather." }], answer },
        body: (t) =>
          Effect.gen(function* () {
            yield* advance(30_000);
            expect(t.texts(), answer).toEqual([...expected]);
          }),
      });
    }
  });

  test("no narration and a fast answer: nothing but the answer", async () => {
    await run({
      agent: { ms: 19_999 },
      body: (t, events) =>
        Effect.gen(function* () {
          yield* advance(19_999);
          expect(t.texts()).toEqual(["final"]);
          yield* advance(60_000);
          expect(t.texts()).toEqual(["final"]);
          expect(ackEvents(events)).toEqual([]);
        }),
    });
  });

  test("no narration and a slow turn: the canned line exactly once at afterMs, no model side call", async () => {
    const calls = { ack: 0, history: [] as string[] };
    await run({
      agent: { ms: 60_000, acknowledge: () => Effect.succeed("port text"), calls },
      body: (t, events) =>
        Effect.gen(function* () {
          yield* advance(19_999);
          expect(t.texts()).toEqual([]);
          yield* advance(1);
          expect(t.texts()).toEqual(["Still working on it…"]);
          yield* advance(40_000);
          expect(t.texts()).toEqual(["Still working on it…", "final"]);
          expect(calls.ack).toBe(0);
          expect(ackEvents(events).map((e) => [e.source, e.ackFallbackReason])).toEqual([["canned", undefined]]);
        }),
    });
  });

  test("narration after the canned line is dropped; afterMs and text are configurable", async () => {
    await run({
      ack: { afterMs: 5000, text: "Hang on" },
      agent: { ms: 10_000, narrate: [{ at: 6000, text: "Too late." }] },
      body: (t) =>
        Effect.gen(function* () {
          yield* advance(5000);
          expect(t.texts()).toEqual(["Hang on"]);
          yield* advance(5000);
          expect(t.texts()).toEqual(["Hang on", "final"]);
        }),
    });
  });

  test("narration that sanitizes to nothing is skipped; the next usable one is forwarded", async () => {
    await run({
      agent: { ms: 10_000, narrate: [{ at: 500, text: " ** " }, { at: 1500, text: "Looking." }] },
      body: (t) =>
        Effect.gen(function* () {
          yield* advance(1500);
          expect(t.texts()).toEqual(["Looking."]);
        }),
    });
  });

  test("a narration send still in flight when the turn ends lands before the final reply", async () => {
    const inner = makeScriptedAdapter({ id: "chan" });
    const adapter: ChannelAdapter = {
      ...inner,
      send: (m) => (m.text === "Looking." ? Effect.zipRight(Effect.sleep(2000), inner.send(m)) : inner.send(m)),
    };
    const t = { inner, adapter, pulses: [] as string[], texts: () => inner.sends.map((s) => s.text) };
    await run({
      t,
      agent: { ms: 1000, narrate: [{ at: 500, text: "Looking." }] },
      body: () =>
        Effect.gen(function* () {
          yield* advance(1000);
          yield* advance(5000);
          expect(t.texts()).toEqual(["Looking.", "final"]);
        }),
    });
  });

  test("explicit model source still calls the acknowledge port", async () => {
    const calls = { ack: 0, history: [] as string[] };
    await run({
      ack: { source: "model" },
      agent: { ms: 10_000, acknowledge: () => Effect.succeed("Model ack."), calls },
      body: (t) =>
        Effect.gen(function* () {
          yield* advance(4000);
          expect(t.texts()).toEqual(["Model ack."]);
          expect(calls.ack).toBe(1);
        }),
    });
  });

  test("stripSentNarration", () => {
    expect(stripSentNarration("final", undefined)).toBe("final");
    expect(stripSentNarration(" Looking. ", "Looking.")).toBe("");
    expect(stripSentNarration("Looking. Done.", " Looking.")).toBe("Done.");
    expect(stripSentNarration("Done.", "Looking.")).toBe("Done.");
  });
});

describe("route ack: Telegram typing", () => {
  test("sendTyping calls sendChatAction typing in the chat, with the thread when numeric", async () => {
    const fake = makeFakeTelegram();
    const bot = new TelegramChannelAdapter({ id: "tg", token: FAKE_TOKEN, fetch: fake.fetch });
    await Effect.runPromise(bot.sendTyping({ channelId: "42", threadId: "7" }));
    await Effect.runPromise(bot.sendTyping({ channelId: "42", threadId: "not-numeric" }));
    expect(fake.actions.map((a) => a.params)).toEqual([
      { chat_id: 42, action: "typing", message_thread_id: 7 },
      { chat_id: 42, action: "typing" },
    ]);
  });
});

describe("route ack: config", () => {
  const platformOf = () => "scripted";
  const check = (ack: unknown) =>
    Effect.runPromiseExit(validateRoutes([route({ ack: ack as RouteSpecInput["ack"] })], platformOf));

  test("defaults and rotation are deterministic", () => {
    expect(resolveAck(undefined)).toBeUndefined();
    expect(resolveAck(false)).toBeUndefined();
    expect(resolveAck({})).toEqual({ afterMs: 20_000, texts: ["Still working on it…"], typing: true, source: "narration", modelTimeoutMs: 12_000 });
    expect(resolveAck(canned)).toEqual({ afterMs: 4000, texts: ["On it..."], typing: true, source: "canned", modelTimeoutMs: 12_000 });
    expect(resolveAck({ source: "model" })).toMatchObject({ afterMs: 4000, texts: ["On it..."], source: "model" });
    expect(resolveAck({ afterMs: 9000, text: "Hang on" })).toMatchObject({ afterMs: 9000, texts: ["Hang on"], source: "narration" });
    expect(pickAckText(["a", "b", "c"], "m1")).toBe(pickAckText(["a", "b", "c"], "m1"));
  });

  test("valid and invalid ack shapes", async () => {
    expect((await check({}))._tag).toBe("Success");
    expect((await check(false))._tag).toBe("Success");
    expect((await check({ afterMs: 1500, text: ["One", "Two"] }))._tag).toBe("Success");
    for (const bad of [
      { afterMs: -1 },
      { afterMs: 1.5 },
      { afterMs: 999_999 },
      { text: "" },
      { text: [] },
      { text: "x".repeat(201) },
      { text: Array.from({ length: 11 }, () => "x") },
    ]) {
      expect((await check(bad))._tag).toBe("Failure");
    }
  });

  test("source and modelTimeoutMs bounds", async () => {
    expect((await check({ source: "model", modelTimeoutMs: 1 }))._tag).toBe("Success");
    expect((await check({ source: "model", modelTimeoutMs: 30_000 }))._tag).toBe("Success");
    for (const bad of [{ source: "llm" }, { modelTimeoutMs: 0 }, { modelTimeoutMs: 30_001 }, { modelTimeoutMs: 1.5 }]) {
      expect((await check(bad))._tag).toBe("Failure");
    }
  });

  test("sanitizeAckText strips markdown, flattens and caps", () => {
    expect(sanitizeAckText("**Checking** the `repo`\n\n- see [docs](http://x.y)")).toBe("Checking the repo see docs");
    expect(sanitizeAckText("```ts\ncode\n```")).toBeUndefined();
    expect(sanitizeAckText("   ")).toBeUndefined();
    const long = sanitizeAckText("a".repeat(500)) ?? "";
    expect(long.length).toBe(MAX_MODEL_ACK_CHARS);
  });

  test("webhook routes reject ack", async () => {
    const exit = await Effect.runPromiseExit(validateRoutes([route({ ack: {}, allow: [] })], () => "webhook"));
    expect(exit._tag).toBe("Failure");
  });
});
