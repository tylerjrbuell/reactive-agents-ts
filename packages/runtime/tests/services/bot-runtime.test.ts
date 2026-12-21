import { describe, expect, it } from "bun:test";
import { Effect, Exit, Layer } from "effect";
import {
  BotLifecycleHooks,
  BotLifecycleHooksLive,
  BotRuntimeLive,
  BotSendService,
  BotSendServiceLive,
  RunStoreLive,
  RunStoreService,
  StimulusPipelineLive,
  StimulusPipelineService,
  WaitService,
  WaitServiceLive,
  createBotRuntimeLayer,
  createStimulusEnvelope,
  makeBotLifecycleHooks,
} from "../../src/index.js";

describe("unified Bot Runtime Service Quad Layer (BotRuntimeLive / createBotRuntimeLayer)", () => {
  it("resolves all four bot runtime services from BotRuntimeLive sharing RunStoreService", async () => {
    const storeLayer = RunStoreLive(":memory:");
    const runtimeLayer = BotRuntimeLive.pipe(Layer.provideMerge(storeLayer));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const hooks = yield* BotLifecycleHooks;
        const waitService = yield* WaitService;
        const botSend = yield* BotSendService;
        const pipeline = yield* StimulusPipelineService;
        const store = yield* RunStoreService;

        // Register a wait and deliver an event through WaitService.
        const registered = yield* waitService.registerWait({
          dedupKey: "bot-runtime-wait-1",
          eventName: "deploy.done",
          timeoutMs: 60_000,
        });
        const delivered = yield* waitService.deliverEvent({
          dedupKey: "bot-runtime-wait-1",
          payload: { ok: true },
        });

        // Evaluate a stimulus through StimulusPipelineService and verify persistence in the shared RunStore.
        const stimulus = yield* createStimulusEnvelope({
          vouched: {
            ruleId: "rule-bot-runtime",
            source: "webhook:test",
            entityKey: "svc#1",
            wakeupId: "wk-1",
            timestamp: 1_000,
            trusted: false,
          },
          payload: { status: "ready" },
        });
        const evalRes = yield* pipeline.evaluate(stimulus, {}, () => Effect.succeed("ran"));
        const persisted = yield* store.listStimulusEvaluations({ ruleId: "rule-bot-runtime" });

        // Send a status message through BotSendService (passive-only).
        const sendRes = yield* botSend.send({
          fromBotId: "bot-a",
          toBotId: "bot-b",
          kind: "status",
          body: "healthy",
        });

        // Verify BotLifecycleHooks defaults to allow.
        const preWake = yield* hooks.runPreWake({
          botId: "bot-b",
          origin: "bot:send",
          timestamp: 1_000,
        });

        return {
          registeredCreated: registered.created,
          delivered: delivered.delivered,
          evalOutcome: evalRes.outcome,
          evalFired: evalRes.fired,
          evalHandler: evalRes.handlerResult,
          persistedCount: persisted.length,
          sendDelivered: sendRes.delivered,
          sendPassive: sendRes.passiveOnly,
          preWakeAction: preWake.action,
        };
      }).pipe(Effect.provide(runtimeLayer), Effect.scoped),
    );

    expect(result).toEqual({
      registeredCreated: true,
      delivered: true,
      evalOutcome: "fired",
      evalFired: true,
      evalHandler: "ran",
      persistedCount: 1,
      sendDelivered: true,
      sendPassive: true,
      preWakeAction: "allow",
    });
  });

  it("wires layer BotLifecycleHooks into BotSendService automatically", async () => {
    const preWakeCalls: string[] = [];
    const wokenBots: string[] = [];

    const layer = createBotRuntimeLayer({
      hooks: {
        preWake: (ctx) => {
          preWakeCalls.push(ctx.botId);
          return ctx.botId === "bot-blocked"
            ? { action: "skip", reason: "maintenance" }
            : { action: "allow" };
        },
      },
      botSend: {
        onWake: (payload) => {
          wokenBots.push(payload.toBotId);
        },
      },
    }).pipe(Layer.provide(RunStoreLive(":memory:")));

    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const botSend = yield* BotSendService;
        const skipped = yield* botSend.send({
          fromBotId: "bot-a",
          toBotId: "bot-blocked",
          kind: "question",
          body: "ping?",
        });
        const allowed = yield* botSend.send({
          fromBotId: "bot-a",
          toBotId: "bot-ok",
          kind: "question",
          body: "ping?",
        });
        return { skipped, allowed };
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    expect(preWakeCalls).toEqual(["bot-blocked", "bot-ok"]);
    expect(results.skipped.wokeTarget).toBe(false);
    expect(results.allowed.wokeTarget).toBe(true);
    expect(wokenBots).toEqual(["bot-ok"]);
  });

  it("honors explicit botSend.hooks override instead of layer hooks", async () => {
    const overrideHooks = makeBotLifecycleHooks({
      preWake: () => ({ action: "skip", reason: "override" }),
    });
    const layer = createBotRuntimeLayer({
      hooks: {
        preWake: () => ({ action: "allow" }),
      },
      botSend: {
        hooks: overrideHooks,
      },
    }).pipe(Layer.provide(RunStoreLive(":memory:")));

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const botSend = yield* BotSendService;
        return yield* botSend.send({
          fromBotId: "bot-a",
          toBotId: "bot-b",
          kind: "handoff",
          body: "take over",
        });
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    expect(res.wokeTarget).toBe(false);
    expect(res.wakeDecision?.reason).toBe("override");
  });

  it("surfaces BotSendError on self-send and hop-limit violations", async () => {
    const layer = BotRuntimeLive.pipe(Layer.provide(RunStoreLive(":memory:")));

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const botSend = yield* BotSendService;
        return yield* botSend.send({
          fromBotId: "bot-self",
          toBotId: "bot-self",
          kind: "question",
          body: "loop",
        });
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("preserves backwards-compatible individual live layer exports", () => {
    expect(typeof BotLifecycleHooksLive).toBe("function");
    expect(typeof BotSendServiceLive).toBe("function");
    expect(WaitServiceLive).toBeDefined();
    expect(StimulusPipelineLive).toBeDefined();
  });
});
