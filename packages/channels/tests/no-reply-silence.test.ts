// Run: bun run repo test packages/channels/tests/no-reply-silence.test.ts
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import { makeScheduleRegistry, type ScheduleRegistryService } from "@reactive-agents/gateway";
import {
  NO_REPLY_POLICY,
  NO_REPLY_REASON,
  NO_REPLY_TOKEN,
  isSilentOutput,
  ChannelService,
  SessionBridge,
  TriggerRegistry,
  WebhookChannelAdapter,
  alwaysExecutePolicy,
  createChannelRouter,
  deliverScheduleResult,
  makeMemoryLeases,
  makeSqliteRouterStore,
  type AgentResolver,
  type ChannelRouter,
  type ChannelRouterOptions,
  type RoutedReply,
  type RoutedTurn,
  type RouteSpecInput,
} from "../src/index.js";
import { env, makeFakeAgents, makeScriptedAdapter, waitFor } from "./routing/scripted.js";

const quiet = () => new Promise<void>((r) => setTimeout(r, 40));

const makeCustomAgents = (
  respond: (turn: RoutedTurn) => Effect.Effect<RoutedReply>,
) => {
  const calls: RoutedTurn[] = [];
  const resolver: AgentResolver = {
    open: () =>
      Effect.succeed({
        send: (turn: RoutedTurn) =>
          Effect.gen(function* () {
            calls.push(turn);
            return yield* respond(turn);
          }),
        close: Effect.void,
      }),
  };
  return { resolver, calls };
};

const route = (id: string, over: Partial<RouteSpecInput> = {}): RouteSpecInput => ({
  id,
  match: { channelId: "chan" },
  target: { agentId: `agent-${id}` },
  allow: ["scripted:alice"],
  ...over,
});

const withRouter = <A>(
  opts: Omit<ChannelRouterOptions, "leases">,
  body: (router: ChannelRouter) => Effect.Effect<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(createChannelRouter({ ...opts, leases: makeMemoryLeases() }), body),
    ),
  );

describe("Channels NO_REPLY silence protocol", () => {
  it("re-exports NO_REPLY_TOKEN and isSilentOutput from @reactive-agents/channels", () => {
    expect(NO_REPLY_TOKEN).toBe("NO_REPLY");
    expect(NO_REPLY_REASON).toBe("no_reply");
    expect(NO_REPLY_POLICY).toBe("no-reply-silence");
    expect(isSilentOutput("NO_REPLY")).toBe(true);
    expect(isSilentOutput("I will not reply with NO_REPLY")).toBe(false);
  }, 15000);

  it("ChannelRouter suppresses exact NO_REPLY (with/without whitespace), records suppressed outcome, and emits EventBus telemetry", async () => {
    const chan = makeScriptedAdapter({ id: "chan" });
    const events: AgentEvent[] = [];
    const replyFor = (text: string): string => {
      if (text === "status check 1") return "NO_REPLY";
      if (text === "status check 2") return "  NO_REPLY\n\t ";
      return "I will not reply with NO_REPLY";
    };
    const agents = makeCustomAgents((turn) =>
      Effect.succeed({ text: replyFor(turn.text), agentId: "bot-1" }),
    );

    await withRouter(
      {
        channels: [chan],
        routes: [route("r1")],
        agents: agents.resolver,
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      (router) =>
        Effect.gen(function* () {
          // 1. Live exact "NO_REPLY" -> suppressed
          chan.push(env({ id: "msg-silent-1", text: "status check 1" }));
          // 2. Live whitespace-wrapped "NO_REPLY" -> suppressed
          chan.push(env({ id: "msg-silent-2", text: "status check 2" }));
          // 3. Prose mentioning "NO_REPLY" -> delivered normally
          chan.push(env({ id: "msg-prose-3", text: "explain silence" }));

          yield* Effect.promise(() => waitFor(() => agents.calls.length === 3));
          yield* Effect.promise(() => waitFor(() => chan.sends.length === 1));
          yield* Effect.promise(quiet);

          // Only the prose message was sent outbound
          expect(chan.sends.map((s) => s.text)).toEqual(["I will not reply with NO_REPLY"]);

          // ChannelTurnCompleted recorded all 3 turns honestly: 2 silent (reason: "no_reply"), 1 normal
          const completed = events.filter(
            (e): e is Extract<AgentEvent, { _tag: "ChannelTurnCompleted" }> =>
              e._tag === "ChannelTurnCompleted",
          );
          expect(completed).toHaveLength(3);
          expect(completed.filter((e) => e.ok && e.reason === "no_reply")).toHaveLength(2);
          expect(completed.filter((e) => e.ok && e.reason === undefined)).toHaveLength(1);

          // ProactiveActionSuppressed emitted for the 2 silent turns, never for prose
          const suppressed = events.filter(
            (e): e is Extract<AgentEvent, { _tag: "ProactiveActionSuppressed" }> =>
              e._tag === "ProactiveActionSuppressed",
          );
          expect(suppressed).toHaveLength(2);
          const byId = [...suppressed]
            .sort((a, b) => a.eventId.localeCompare(b.eventId))
            .map((e) => ({
              eventId: e.eventId,
              source: e.source,
              reason: e.reason,
              policy: e.policy,
              agentId: e.agentId,
            }));
          expect(byId).toEqual([
            { eventId: "msg-silent-1", source: "channel", reason: "no_reply", policy: "no-reply-silence", agentId: "bot-1" },
            { eventId: "msg-silent-2", source: "channel", reason: "no_reply", policy: "no-reply-silence", agentId: "bot-1" },
          ]);

          // simulate() also marks suppressed: "no_reply" on silent replies and undefined on prose
          const simSilent = yield* router.simulate(env({ id: "sim-1", text: "status check 1" }), "chan");
          expect(simSilent._tag).toBe("Answered");
          if (simSilent._tag === "Answered") {
            expect(simSilent.suppressed).toBe("no_reply");
            expect(simSilent.receipt).toBeUndefined();
          }

          const simProse = yield* router.simulate(env({ id: "sim-2", text: "explain silence" }), "chan");
          expect(simProse._tag).toBe("Answered");
          if (simProse._tag === "Answered") {
            expect(simProse.suppressed).toBeUndefined();
          }
        }),
    );
  }, 15000);

  it("ChannelRouter honors silence opt-out (router-level and per-route) and custom tokens", async () => {
    const chan = makeScriptedAdapter({ id: "chan" });
    const events: AgentEvent[] = [];
    const agents = makeCustomAgents((turn) =>
      Effect.succeed({ text: turn.text === "custom" ? "[QUIET]" : "NO_REPLY" }),
    );

    // Router-level silence: false delivers literal NO_REPLY
    await withRouter(
      {
        channels: [chan],
        routes: [route("r-optout")],
        agents: agents.resolver,
        silence: false,
        eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
      },
      () =>
        Effect.gen(function* () {
          chan.push(env({ id: "m-optout", text: "ping" }));
          yield* Effect.promise(() => waitFor(() => chan.sends.length === 1));
          expect(chan.sends[0]?.text).toBe("NO_REPLY");
          expect(events.some((e) => e._tag === "ProactiveActionSuppressed")).toBe(false);
        }),
    );

    // Per-route custom token overrides default
    const chan2 = makeScriptedAdapter({ id: "chan" });
    const events2: AgentEvent[] = [];
    const agents2 = makeCustomAgents((turn) =>
      Effect.succeed({ text: turn.text === "quiet" ? "  [QUIET]\n" : "NO_REPLY" }),
    );

    await withRouter(
      {
        channels: [chan2],
        routes: [route("r-custom")],
        routeSilence: { "r-custom": { token: "[QUIET]" } },
        agents: agents2.resolver,
        eventBus: { publish: (e) => Effect.sync(() => void events2.push(e)) },
      },
      () =>
        Effect.gen(function* () {
          chan2.push(env({ id: "m-quiet", text: "quiet" }));
          chan2.push(env({ id: "m-default-token", text: "loud" }));
          yield* Effect.promise(() => waitFor(() => agents2.calls.length === 2));
          yield* Effect.promise(() => waitFor(() => chan2.sends.length === 1));
          yield* Effect.promise(quiet);

          expect(chan2.sends.map((s) => s.text)).toEqual(["NO_REPLY"]);
          const suppressed = events2.filter((e) => e._tag === "ProactiveActionSuppressed");
          expect(suppressed).toHaveLength(1);
          expect(suppressed[0]?._tag === "ProactiveActionSuppressed" && suppressed[0].eventId).toBe("m-quiet");
        }),
    );
  }, 15000);

  it("rejects routes with a blank custom silence token", async () => {
    const chan = makeScriptedAdapter({ id: "chan" });
    const agents = makeFakeAgents();

    const err = await Effect.runPromise(
      Effect.scoped(
        createChannelRouter({
          channels: [chan],
          routes: [route("r-bad")],
          routeSilence: { "r-bad": { token: "   " } },
          agents: agents.resolver,
          leases: makeMemoryLeases(),
        }),
      ).pipe(Effect.flip),
    );

    expect(err._tag).toBe("RoutingError");
    if (err._tag === "RoutingError") {
      expect(err.reason).toBe("invalid_route");
    }
  }, 15000);

  it("never forwards NO_REPLY as pre-tool narration ack", async () => {
    const chan = makeScriptedAdapter({ id: "chan" });
    const agents = makeCustomAgents((turn) =>
      Effect.gen(function* () {
        turn.onProgress?.("NO_REPLY");
        yield* Effect.sleep("20 millis");
        return { text: "NO_REPLY" };
      }),
    );

    await withRouter(
      {
        channels: [chan],
        routes: [route("r-ack", { ack: { source: "narration", afterMs: 5000 } })],
        agents: agents.resolver,
      },
      () =>
        Effect.gen(function* () {
          chan.push(env({ id: "m-ack", text: "check" }));
          yield* Effect.promise(() => waitFor(() => agents.calls.length === 1));
          yield* Effect.promise(quiet);
          expect(chan.sends).toHaveLength(0);
        }),
    );
  }, 15000);

  it("settles silent turns cleanly as done (detail: no_reply) in the durable SQLite inbox", async () => {
    const chan = makeScriptedAdapter({ id: "chan" });
    const agents = makeCustomAgents(() => Effect.succeed({ text: "NO_REPLY" }));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* makeSqliteRouterStore({ path: ":memory:" });
          const router = yield* createChannelRouter({
            channels: [chan],
            routes: [route("r-sql")],
            agents: agents.resolver,
            store,
            leases: makeMemoryLeases(),
          });
          chan.push(env({ id: "m-sql-1", text: "heartbeat" }));
          yield* Effect.promise(() => waitFor(() => agents.calls.length === 1));
          yield* Effect.promise(quiet);
          const status = yield* router.status;
          expect(chan.sends).toHaveLength(0);
          expect(status.inbox?.done).toBe(1);
          expect(status.inbox?.failed).toBe(0);
        }),
      ),
    );
  }, 15000);

  it("ChannelService suppresses NO_REPLY from SessionBridge, emits ProactiveActionSuppressed, and delivers prose containing NO_REPLY", async () => {
    const events: AgentEvent[] = [];
    const sent: string[] = [];
    const webhook = new WebhookChannelAdapter({
      id: "wh",
      platform: "telegram-bot",
      allowUnsigned: true,
      onResponse: async (_t, c) => {
        sent.push(c.text);
      },
    });
    const triggers = new TriggerRegistry();
    triggers.setDefaultAgent({});
    const replies = ["NO_REPLY", "  NO_REPLY\n", "I will not reply with NO_REPLY"];
    let idx = 0;
    const sessions = new SessionBridge({
      agentFactory: async () => ({
        chat: async () => ({ message: replies[idx++] ?? "ok" }),
      }),
    });

    const svc = new ChannelService({
      triggers,
      sessions,
      evaluatePolicy: alwaysExecutePolicy,
      taskId: () => "task-1",
      eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
    });

    await Effect.runPromise(svc.registerAdapter(webhook));
    await Effect.runPromise(
      svc.handleInbound("wh", {
        id: "cs-1",
        platform: "telegram-bot",
        channelId: "c1",
        senderId: "u1",
        content: "check 1",
        metadata: {},
        timestamp: new Date(),
      }),
    );
    await Effect.runPromise(
      svc.handleInbound("wh", {
        id: "cs-2",
        platform: "telegram-bot",
        channelId: "c1",
        senderId: "u1",
        content: "check 2",
        metadata: {},
        timestamp: new Date(),
      }),
    );
    await Effect.runPromise(
      svc.handleInbound("wh", {
        id: "cs-3",
        platform: "telegram-bot",
        channelId: "c1",
        senderId: "u1",
        content: "prose",
        metadata: {},
        timestamp: new Date(),
      }),
    );

    expect(sent).toEqual(["I will not reply with NO_REPLY"]);
    const sentEvents = events.filter((e) => e._tag === "ChannelMessageSent");
    expect(sentEvents).toHaveLength(1);
    const suppressedEvents = events.filter(
      (e): e is Extract<AgentEvent, { _tag: "ProactiveActionSuppressed" }> =>
        e._tag === "ProactiveActionSuppressed",
    );
    expect(suppressedEvents).toHaveLength(2);
    expect(suppressedEvents.map((e) => [e.eventId, e.reason, e.policy, e.source])).toEqual([
      ["cs-1", "no_reply", "no-reply-silence", "channel"],
      ["cs-2", "no_reply", "no-reply-silence", "channel"],
    ]);

    await Effect.runPromise(svc.shutdown());
  }, 15000);

  it("ChannelService honors silence: false opt-out", async () => {
    const sent: string[] = [];
    const webhook = new WebhookChannelAdapter({
      id: "wh",
      platform: "telegram-bot",
      allowUnsigned: true,
      onResponse: async (_t, c) => {
        sent.push(c.text);
      },
    });
    const triggers = new TriggerRegistry();
    triggers.setDefaultAgent({});
    const sessions = new SessionBridge({
      agentFactory: async () => ({
        chat: async () => ({ message: "NO_REPLY" }),
      }),
    });
    const svc = new ChannelService({
      triggers,
      sessions,
      evaluatePolicy: alwaysExecutePolicy,
      taskId: () => "task-1",
      silence: false,
    });

    await Effect.runPromise(svc.registerAdapter(webhook));
    await Effect.runPromise(
      svc.handleInbound("wh", {
        id: "cs-optout",
        platform: "telegram-bot",
        channelId: "c1",
        senderId: "u1",
        content: "ping",
        metadata: {},
        timestamp: new Date(),
      }),
    );
    expect(sent).toEqual(["NO_REPLY"]);
    await Effect.runPromise(svc.shutdown());
  }, 15000);

  it("deliverScheduleResult suppresses NO_REPLY, records suppressed delivery on ScheduleRegistry, and publishes EventBus event", async () => {
    const withRun = async <A>(f: (r: ScheduleRegistryService) => Promise<A>): Promise<A> =>
      f(await Effect.runPromise(makeScheduleRegistry({}).pipe(Effect.scoped)));

    await withRun(async (registry) => {
      const s = await Effect.runPromise(
        registry.create({
          id: "cron-silent",
          cron: "*/5 * * * *",
          instruction: "Check alerts; reply NO_REPLY if nothing new",
          delivery: { adapterId: "tg", conversationId: "chat-1" },
        }),
      );
      const fire1 = await Effect.runPromise(registry.runNow("cron-silent"));
      const sent: string[] = [];
      const events: AgentEvent[] = [];
      const channels = {
        deliver: (_id: string, m: { text: string }) =>
          Effect.sync(() => {
            sent.push(m.text);
            return { messageId: "tg-1", adapterId: "tg", platform: "telegram", status: "sent" as const, sentAt: 1 };
          }),
      };

      // Silent output suppressed
      const rec1 = await Effect.runPromise(
        deliverScheduleResult(
          channels,
          registry,
          { scheduleId: s.id, fireId: fire1.fireId, delivery: s.delivery },
          "  NO_REPLY\n",
          {
            agentId: "ops-agent",
            eventBus: { publish: (e) => Effect.sync(() => void events.push(e)) },
          },
        ),
      );
      expect(sent).toEqual([]);
      expect(rec1).toEqual({
        status: "suppressed",
        suppressed: "no_reply",
        adapterId: "tg",
      });
      expect((await Effect.runPromise(registry.lastResult(s.id)))?.delivery).toEqual(rec1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        _tag: "ProactiveActionSuppressed",
        agentId: "ops-agent",
        source: "cron",
        reason: "no_reply",
        policy: "no-reply-silence",
        eventId: fire1.fireId,
      });

      // Prose mentioning NO_REPLY still delivers normally
      const fire2 = await Effect.runPromise(registry.runNow("cron-silent"));
      const rec2 = await Effect.runPromise(
        deliverScheduleResult(
          channels,
          registry,
          { scheduleId: s.id, fireId: fire2.fireId, delivery: s.delivery },
          "I will not reply with NO_REPLY — 2 alerts found",
        ),
      );
      expect(sent).toEqual(["I will not reply with NO_REPLY — 2 alerts found"]);
      expect(rec2?.status).toBe("delivered");

      // Opt-out delivers literal NO_REPLY
      const fire3 = await Effect.runPromise(registry.runNow("cron-silent"));
      const rec3 = await Effect.runPromise(
        deliverScheduleResult(
          channels,
          registry,
          { scheduleId: s.id, fireId: fire3.fireId, delivery: s.delivery },
          "NO_REPLY",
          { silence: false },
        ),
      );
      expect(sent).toEqual(["I will not reply with NO_REPLY — 2 alerts found", "NO_REPLY"]);
      expect(rec3?.status).toBe("delivered");
    });
  }, 15000);
});
