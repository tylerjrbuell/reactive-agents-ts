// Run: bun run repo test packages/gateway/tests/silence.test.ts
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  NO_REPLY_POLICY,
  NO_REPLY_REASON,
  NO_REPLY_TOKEN,
  classifyOutput,
  dispatchGatewayOutput,
  isSilentOutput,
  GatewayService,
  GatewayServiceLive,
  makeScheduleRegistry,
  type EventBusLike,
  type GatewayEvent,
  type TaggedEventLike,
} from "../src/index.js";

const makeEvent = (overrides: Partial<GatewayEvent> = {}): GatewayEvent => ({
  id: "evt-1",
  source: "cron",
  timestamp: new Date(),
  agentId: "monitor-agent",
  priority: "normal",
  payload: {},
  metadata: {},
  ...overrides,
});

const makeBus = () => {
  const published: TaggedEventLike[] = [];
  const bus: EventBusLike = {
    publish: (event) =>
      Effect.sync(() => {
        published.push(event);
      }),
  };
  return { bus, published };
};

describe("Gateway NO_REPLY silence protocol", () => {
  it("exports canonical sentinel constants", () => {
    expect(NO_REPLY_TOKEN).toBe("NO_REPLY");
    expect(NO_REPLY_REASON).toBe("no_reply");
    expect(NO_REPLY_POLICY).toBe("no-reply-silence");
  }, 15000);

  it("matches exact trimmed NO_REPLY and never suppresses prose mentioning NO_REPLY", () => {
    // Exact token with or without surrounding whitespace
    expect(isSilentOutput("NO_REPLY")).toBe(true);
    expect(isSilentOutput("  NO_REPLY  ")).toBe(true);
    expect(isSilentOutput("\n\tNO_REPLY\r\n")).toBe(true);

    // Prose containing NO_REPLY must NEVER be suppressed
    expect(isSilentOutput("I will not reply with NO_REPLY")).toBe(false);
    expect(isSilentOutput("NO_REPLY.")).toBe(false);
    expect(isSilentOutput("NO_REPLY — nothing to report")).toBe(false);
    expect(isSilentOutput("NO_REPLY\nHere is the alert summary.")).toBe(false);
    expect(isSilentOutput("Status: NO_REPLY")).toBe(false);

    // Case-sensitive and non-empty
    expect(isSilentOutput("no_reply")).toBe(false);
    expect(isSilentOutput("No_Reply")).toBe(false);
    expect(isSilentOutput("")).toBe(false);
    expect(isSilentOutput("   \n\t  ")).toBe(false);
    expect(isSilentOutput(null)).toBe(false);
    expect(isSilentOutput(undefined)).toBe(false);
  }, 15000);

  it("supports opting out and configuring custom silence tokens", () => {
    expect(isSilentOutput("NO_REPLY", false)).toBe(false);
    expect(isSilentOutput("NO_REPLY", { enabled: false })).toBe(false);
    expect(isSilentOutput("[SILENT]", { token: "[SILENT]" })).toBe(true);
    expect(isSilentOutput("  [SILENT]\n", { token: "[SILENT]" })).toBe(true);
    expect(isSilentOutput("NO_REPLY", { token: "[SILENT]" })).toBe(false);
    expect(isSilentOutput("Not [SILENT] at all", { token: "[SILENT]" })).toBe(false);
    // Blank custom token must never match empty strings or normal text
    expect(isSilentOutput("", { token: "   " })).toBe(false);
    expect(isSilentOutput("   ", { token: "" })).toBe(false);
    expect(isSilentOutput("NO_REPLY", { token: "" })).toBe(false);
  }, 15000);

  it("classifies silent vs deliverable output into a typed dispatch result", () => {
    expect(classifyOutput("NO_REPLY")).toEqual({
      suppressed: "no_reply",
      token: "NO_REPLY",
    });
    expect(classifyOutput("  NO_REPLY\n")).toEqual({
      suppressed: "no_reply",
      token: "NO_REPLY",
    });
    expect(classifyOutput("I will not reply with NO_REPLY")).toEqual({
      suppressed: false,
      output: "I will not reply with NO_REPLY",
    });
  }, 15000);

  it("suppresses cron, webhook, and heartbeat NO_REPLY outputs via GatewayService and publishes EventBus telemetry", async () => {
    const { bus, published } = makeBus();
    const layer = GatewayServiceLive({}, bus);

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const gw = yield* GatewayService;
        const cronRes = yield* gw.handleOutput(
          makeEvent({ id: "cron-1", source: "cron" }),
          "NO_REPLY",
        );
        const webhookRes = yield* gw.handleOutput(
          makeEvent({ id: "wh-1", source: "webhook" }),
          "  NO_REPLY\n",
        );
        const heartbeatRes = yield* gw.handleOutput(
          makeEvent({ id: "hb-1", source: "heartbeat" }),
          "\tNO_REPLY ",
        );
        const proseRes = yield* gw.handleOutput(
          makeEvent({ id: "cron-2", source: "cron" }),
          "I will not reply with NO_REPLY",
        );
        const status = yield* gw.status();
        return { cronRes, webhookRes, heartbeatRes, proseRes, status };
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome.cronRes).toEqual({ suppressed: "no_reply", token: "NO_REPLY" });
    expect(outcome.webhookRes).toEqual({ suppressed: "no_reply", token: "NO_REPLY" });
    expect(outcome.heartbeatRes).toEqual({ suppressed: "no_reply", token: "NO_REPLY" });
    expect(outcome.proseRes).toEqual({
      suppressed: false,
      output: "I will not reply with NO_REPLY",
    });

    expect(outcome.status.stats.silentCompletions).toBe(3);
    expect(outcome.status.stats.actionsSuppressed).toBe(3);

    const suppressedEvents = published.filter((e) => e._tag === "ProactiveActionSuppressed");
    expect(suppressedEvents).toHaveLength(3);
    expect(suppressedEvents.map((e) => [e["source"], e["eventId"], e["reason"], e["policy"]])).toEqual([
      ["cron", "cron-1", "no_reply", "no-reply-silence"],
      ["webhook", "wh-1", "no_reply", "no-reply-silence"],
      ["heartbeat", "hb-1", "no_reply", "no-reply-silence"],
    ]);
    for (const evt of suppressedEvents) {
      expect(evt["agentId"]).toBe("monitor-agent");
      expect(typeof evt["timestamp"]).toBe("number");
    }
  }, 15000);

  it("honors silence: false and custom silence token in GatewayServiceLive config", async () => {
    const { bus: optOutBus, published: optOutEvents } = makeBus();
    const optOutLayer = GatewayServiceLive({ silence: false }, optOutBus);

    const optOut = await Effect.runPromise(
      Effect.gen(function* () {
        const gw = yield* GatewayService;
        const res = yield* gw.handleOutput(makeEvent({ id: "cron-optout" }), "NO_REPLY");
        const status = yield* gw.status();
        return { res, status };
      }).pipe(Effect.provide(optOutLayer)),
    );

    expect(optOut.res).toEqual({ suppressed: false, output: "NO_REPLY" });
    expect(optOut.status.stats.silentCompletions).toBe(0);
    expect(optOutEvents).toHaveLength(0);

    const { bus: customBus, published: customEvents } = makeBus();
    const customLayer = GatewayServiceLive({ silence: { enabled: true, token: "SILENT_OK" } }, customBus);

    const custom = await Effect.runPromise(
      Effect.gen(function* () {
        const gw = yield* GatewayService;
        const defaultTokenRes = yield* gw.handleOutput(makeEvent({ id: "c1" }), "NO_REPLY");
        const customTokenRes = yield* gw.handleOutput(makeEvent({ id: "c2" }), "  SILENT_OK ");
        const status = yield* gw.status();
        return { defaultTokenRes, customTokenRes, status };
      }).pipe(Effect.provide(customLayer)),
    );

    expect(custom.defaultTokenRes).toEqual({ suppressed: false, output: "NO_REPLY" });
    expect(custom.customTokenRes).toEqual({ suppressed: "no_reply", token: "SILENT_OK" });
    expect(custom.status.stats.silentCompletions).toBe(1);
    expect(customEvents).toHaveLength(1);
    expect(customEvents[0]?.["eventId"]).toBe("c2");
  }, 15000);

  it("dispatchGatewayOutput works standalone with optional EventBus", async () => {
    const { bus, published } = makeBus();
    const silent = await Effect.runPromise(
      dispatchGatewayOutput(makeEvent({ id: "wh-standalone", source: "webhook" }), "NO_REPLY", { bus }),
    );
    expect(silent).toEqual({ suppressed: "no_reply", token: "NO_REPLY" });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      _tag: "ProactiveActionSuppressed",
      source: "webhook",
      eventId: "wh-standalone",
      reason: "no_reply",
      policy: "no-reply-silence",
    });

    const deliverable = await Effect.runPromise(
      dispatchGatewayOutput(makeEvent({ id: "wh-ok", source: "webhook" }), "Alert triggered", { bus }),
    );
    expect(deliverable).toEqual({ suppressed: false, output: "Alert triggered" });
    expect(published).toHaveLength(1);
  }, 15000);

  it("records suppressed: no_reply on ScheduleRegistry run and delivery records", async () => {
    const last = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* makeScheduleRegistry({});
          const schedule = yield* registry.create({
            id: "silent-check",
            cron: "*/5 * * * *",
            instruction: "Check health; reply NO_REPLY if healthy",
            delivery: { adapterId: "telegram", conversationId: "chat-1" },
          });
          const fire = yield* registry.runNow(schedule.id);
          yield* registry.completeRun(schedule.id, fire.fireId, {
            status: "succeeded",
            suppressed: "no_reply",
          });
          yield* registry.recordDelivery(schedule.id, fire.fireId, {
            status: "suppressed",
            suppressed: "no_reply",
            adapterId: "telegram",
          });
          return yield* registry.lastResult(schedule.id);
        }),
      ),
    );

    expect(last?.status).toBe("succeeded");
    expect(last?.suppressed).toBe("no_reply");
    expect(last?.delivery).toEqual({
      status: "suppressed",
      suppressed: "no_reply",
      adapterId: "telegram",
    });
  }, 15000);
});
