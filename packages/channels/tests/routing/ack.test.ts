import { describe, expect, test } from "bun:test";
import { Effect, Logger, TestClock, TestContext } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import type { ChannelAdapter } from "../../src/adapter.js";
import { TelegramChannelAdapter } from "../../src/adapters/telegram.js";
import { channelError } from "../../src/errors.js";
import {
  MAX_ACK_CHARS,
  MODEL_ACK_RETIRED_NOTICE,
  makeOnceNotice,
  modelAckRetiredNotice,
  pickAckText,
  resolveAck,
  sanitizeAckText,
  stripSentNarration,
} from "../../src/routing/ack.js";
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

const ackEvents = (events: AgentEvent[]) =>
  events.filter((e): e is Extract<AgentEvent, { _tag: "ChannelTurnAcknowledged" }> => e._tag === "ChannelTurnAcknowledged");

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

/**
 * Agent that pushes narration `narrate` ms into a `ms` turn. Its session also offers the legacy
 * `acknowledge` side completion (resolvers built before the `model` source was retired still do);
 * `calls.ack` counts every call, so a pin can prove the router never makes one.
 */
const narratingAgent = (opts: {
  ms: number;
  narrate?: ReadonlyArray<{ at: number; text: string }>;
  calls?: { ack: number };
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
          return { text: opts.answer ?? "final" };
        }),
      acknowledge: () =>
        Effect.sync(() => {
          if (opts.calls) opts.calls.ack += 1;
          return "side completion answered the question";
        }),
      close: Effect.void,
    }),
});

/** Sent texts with the time each went out, plus the ack events, for one route over `horizon` ms. */
const timeline = async (ack: RouteSpecInput["ack"], agent: Parameters<typeof narratingAgent>[0], horizon: number) => {
  const t = withTyping();
  const events: AgentEvent[] = [];
  const sent: Array<readonly [number, string]> = [];
  await runRouter(
    {
      channels: [t.adapter],
      routes: [route({ ack })],
      agents: narratingAgent(agent),
      eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
    },
    Effect.gen(function* () {
      t.inner.push(env());
      for (let at = 0; at <= horizon; at += 500) {
        yield* advance(at === 0 ? 0 : 500);
        for (const text of t.texts().slice(sent.length)) sent.push([at, text]);
      }
    }),
  );
  return { sent, acks: ackEvents(events), pulses: t.pulses.length };
};

describe("route ack: retired source model", () => {
  const scenarios: ReadonlyArray<{ name: string; agent: Parameters<typeof narratingAgent>[0]; ack?: object }> = [
    { name: "narration then a long turn", agent: { ms: 30_000, narrate: [{ at: 1000, text: "**Checking** the weather." }, { at: 3000, text: "Again." }] } },
    { name: "no narration, slow turn", agent: { ms: 60_000 } },
    { name: "no narration, fast turn", agent: { ms: 5000 } },
    { name: "unusable narration, then usable", agent: { ms: 10_000, narrate: [{ at: 500, text: " ** " }, { at: 1500, text: "Looking." }] } },
    { name: "narration repeated by the answer", agent: { ms: 5000, narrate: [{ at: 1000, text: "Looking." }], answer: "Looking.\n\nDone." } },
    { name: "explicit afterMs, text and modelTimeoutMs", agent: { ms: 10_000 }, ack: { afterMs: 4000, text: "Hang on", modelTimeoutMs: 500 } },
  ];

  for (const s of scenarios) {
    test(`behaves exactly like narration and never calls a completion: ${s.name}`, async () => {
      const calls = { ack: 0 };
      const asNarration = await timeline({ ...s.ack, source: "narration" } as RouteSpecInput["ack"], s.agent, 70_000);
      const asModel = await timeline({ ...s.ack, source: "model" } as RouteSpecInput["ack"], { ...s.agent, calls }, 70_000);
      expect(asModel).toEqual(asNarration);
      expect(calls.ack).toBe(0);
      for (const e of asModel.acks) {
        expect(e.source).not.toBe("model");
        expect(e.ackFallbackReason).toBeUndefined();
        expect(e.ackLatencyMs).toBeUndefined();
      }
    });
  }

  test("the narration and canned sources never call the legacy acknowledge port either", async () => {
    for (const ack of [{}, canned]) {
      const calls = { ack: 0 };
      await timeline(ack, { ms: 30_000, narrate: [{ at: 1000, text: "Looking." }], calls }, 31_000);
      expect(calls.ack).toBe(0);
    }
  });

  test("resolveAck maps model to narration with narration defaults", () => {
    expect(resolveAck({ source: "model" })).toEqual(resolveAck({ source: "narration" }));
    expect(resolveAck({ source: "model", modelTimeoutMs: 500 })).toEqual(resolveAck({}));
  });

  test("validateRoutes accepts a saved model route and logs the retirement notice", async () => {
    const out = await Effect.runPromise(validateRoutes([route({ ack: { source: "model", modelTimeoutMs: 99_999 } })], () => "scripted"));
    expect(out).toHaveLength(1);
    expect(modelAckRetiredNotice.fired).toBe(true);
  });

  test("a once-notice logs one warning per process however often it runs", async () => {
    const logs: string[] = [];
    const capture = Logger.replace(
      Logger.defaultLogger,
      Logger.make(({ message, logLevel }) => void logs.push(`${logLevel.label}:${String(Array.isArray(message) ? message.join(" ") : message)}`)),
    );
    const notice = makeOnceNotice(MODEL_ACK_RETIRED_NOTICE);
    expect(notice.fired).toBe(false);
    await Effect.runPromise(Effect.all([notice.emit, notice.emit, notice.emit]).pipe(Effect.provide(capture)));
    expect(logs).toEqual([`WARN:${MODEL_ACK_RETIRED_NOTICE}`]);
    expect(notice.fired).toBe(true);
  });
});

describe("route ack: source narration (the default)", () => {
  const run = async (opts: {
    agent: Parameters<typeof narratingAgent>[0];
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
        agents: narratingAgent(opts.agent),
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      Effect.gen(function* () {
        t.inner.push(env());
        yield* opts.body(t, events);
      }),
    );
  };

  test("first narration is forwarded at once, exactly once; later narration dropped; no model side call", async () => {
    const calls = { ack: 0 };
    await run({
      agent: {
        ms: 30_000, // runs past afterMs (20 s): the canned line must not follow the narration
        narrate: [{ at: 1000, text: "**Checking** the weather." }, { at: 3000, text: "Now the forecast." }],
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
    const calls = { ack: 0 };
    await run({
      agent: { ms: 60_000, calls },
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

  test("source canned ignores narration", async () => {
    await run({
      ack: canned,
      agent: { ms: 8000, narrate: [{ at: 100, text: "narrated" }] },
      body: (t) =>
        Effect.gen(function* () {
          yield* advance(4000);
          expect(t.texts()).toEqual(["On it..."]);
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
    expect(resolveAck({})).toEqual({ afterMs: 20_000, texts: ["Still working on it…"], typing: true, source: "narration" });
    expect(resolveAck(canned)).toEqual({ afterMs: 4000, texts: ["On it..."], typing: true, source: "canned" });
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

  test("source must be a known literal; the ignored modelTimeoutMs never fails a saved config", async () => {
    expect((await check({ source: "llm" }))._tag).toBe("Failure");
    for (const ok of [{ source: "model" }, { source: "model", modelTimeoutMs: 0 }, { modelTimeoutMs: 30_001 }]) {
      expect((await check(ok))._tag).toBe("Success");
    }
  });

  test("sanitizeAckText strips markdown, flattens and caps", () => {
    expect(sanitizeAckText("**Checking** the `repo`\n\n- see [docs](http://x.y)")).toBe("Checking the repo see docs");
    expect(sanitizeAckText("```ts\ncode\n```")).toBeUndefined();
    expect(sanitizeAckText("   ")).toBeUndefined();
    const long = sanitizeAckText("a".repeat(500)) ?? "";
    expect(long.length).toBe(MAX_ACK_CHARS);
  });

  test("webhook routes reject ack", async () => {
    const exit = await Effect.runPromiseExit(validateRoutes([route({ ack: {}, allow: [] })], () => "webhook"));
    expect(exit._tag).toBe("Failure");
  });
});
