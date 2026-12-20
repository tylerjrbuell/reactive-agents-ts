import { describe, it, expect } from "bun:test";
import { Duration, Effect, Fiber, Layer, TestClock, TestContext } from "effect";
import { ToolExecutionError } from "@reactive-agents/tools";
import { RunStoreLive, RunStoreService } from "../../src/services/run-store.js";
import { WaitService, WaitServiceLive } from "../../src/services/wait-service.js";
import {
  BotSendError,
  makeBotSendService,
} from "../../src/services/bot-send.js";
import { makeBotLifecycleHooks } from "../../src/services/bot-lifecycle-hooks.js";
import {
  DecisionGateConflictError,
  WorkItemNotFoundError,
} from "../../src/services/run-ledger-facts.js";
import {
  ASK_OWNER_TOOL_NAME,
  BOT_SEND_TOOL_NAME,
  WAIT_TOOL_NAME,
  createAskOwnerTool,
  createBotSendTool,
  createBotTools,
  createWaitTool,
  type AskOwnerToolOutput,
  type BotSendToolOutput,
  type WaitToolAwaitOutput,
  type WaitToolRegisterOutput,
} from "../../src/services/bot-tools.js";

const makeTestLayer = () => {
  const storeLayer = RunStoreLive(":memory:");
  const waitLayer = WaitServiceLive.pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(TestContext.TestContext, storeLayer, waitLayer);
};

describe("Train 4.2D — Bot tools (wait, ask_owner, bot_send)", () => {
  describe("wait tool (WaitService over C1 RunStore)", () => {
    it("registers durably and deduplicates repeated dedupKey", async () => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const waits = yield* WaitService;
          const tool = createWaitTool(waits);

          const first = (yield* tool.handler({
            waitId: "w-1",
            dedupKey: "dedup-deploy-1",
            eventName: "deploy.finished",
            workItemId: "wi-1",
            timeoutMs: 60_000,
            mode: "register",
          })) as WaitToolRegisterOutput;

          const duplicate = (yield* tool.handler({
            waitId: "w-2",
            dedupKey: "dedup-deploy-1",
            eventName: "deploy.finished",
            timeoutMs: 60_000,
            mode: "register",
          })) as WaitToolRegisterOutput;

          const stored = yield* waits.getWaitByDedupKey("dedup-deploy-1");
          return { first, duplicate, stored };
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(result.first.mode).toBe("register");
      expect(result.first.created).toBe(true);
      expect(result.first.wait.waitId).toBe("w-1");
      expect(result.duplicate.mode).toBe("register");
      expect(result.duplicate.created).toBe(false);
      expect(result.duplicate.wait.waitId).toBe("w-1");
      expect(result.stored?.status).toBe("pending");
    });

    it("parks on event OR deadline and replays pre-settled wait immediately", async () => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const waits = yield* WaitService;
          const tool = createWaitTool(waits);

          const waiter = yield* Effect.fork(
            tool.handler({
              waitId: "w-event",
              dedupKey: "dedup-ci-1",
              eventName: "ci.done",
              timeoutMs: 30_000,
            }),
          );

          yield* TestClock.adjust(Duration.seconds(3));

          const firstDelivery = yield* waits.deliverEvent({
            dedupKey: "dedup-ci-1",
            payload: { green: true },
            wakeupId: "wake-1",
          });
          const dupDelivery = yield* waits.deliverEvent({
            dedupKey: "dedup-ci-1",
            payload: { green: false },
            wakeupId: "wake-2",
          });

          const awaited = (yield* Fiber.join(waiter)) as WaitToolAwaitOutput;
          const replayed = (yield* tool.handler({
            dedupKey: "dedup-ci-1",
            eventName: "ci.done",
            timeoutMs: 30_000,
          })) as WaitToolAwaitOutput;

          return { firstDelivery, dupDelivery, awaited, replayed };
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(result.firstDelivery.delivered).toBe(true);
      expect(result.dupDelivery.delivered).toBe(false);
      expect(result.dupDelivery.alreadyResolved).toBe(true);
      expect(result.awaited.mode).toBe("await");
      expect(result.awaited.outcome).toBe("event");
      expect(result.awaited.payload).toEqual({ green: true });
      expect(result.replayed.outcome).toBe("event");
      expect(result.replayed.payload).toEqual({ green: true });
    });

    it("resolves with deadline when no event arrives", async () => {
      const awaited = await Effect.runPromise(
        Effect.gen(function* () {
          const waits = yield* WaitService;
          const tool = createWaitTool(waits);

          const fiber = yield* Effect.fork(
            tool.handler({
              dedupKey: "dedup-timeout-1",
              eventName: "never.happens",
              timeoutMs: 10_000,
            }),
          );
          yield* TestClock.adjust(Duration.seconds(10));
          return (yield* Fiber.join(fiber)) as WaitToolAwaitOutput;
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(awaited.outcome).toBe("deadline");
      expect(awaited.wait.status).toBe("resolved_deadline");
    });

    it("fails cleanly via Effect.flip when neither deadlineAt nor timeoutMs is given", async () => {
      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const waits = yield* WaitService;
          const tool = createWaitTool(waits);
          return yield* Effect.flip(
            tool.handler({
              dedupKey: "dedup-missing-deadline",
              eventName: "ev",
            }),
          );
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(err).toBeInstanceOf(ToolExecutionError);
      expect(err.toolName).toBe(WAIT_TOOL_NAME);
      expect(err.message).toContain("deadlineAt or timeoutMs");
    });

    it("fails cleanly via Effect.flip on schema validation error", async () => {
      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const waits = yield* WaitService;
          const tool = createWaitTool(waits);
          return yield* Effect.flip(
            tool.handler({
              dedupKey: "   ",
              eventName: "ev",
              timeoutMs: -5,
            }),
          );
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(err).toBeInstanceOf(ToolExecutionError);
      expect(err.toolName).toBe(WAIT_TOOL_NAME);
      expect(err.message).toContain("Invalid wait arguments");
    });
  });

  describe("ask_owner tool (DecisionGate over C1 RunStore)", () => {
    it("opens a DecisionGate linked to a WorkItem and enforces single-active-question", async () => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          yield* store.createWorkItem({
            workItemId: "wi-100",
            agentId: "bot-alpha",
            title: "Ship release",
          });

          const tool = createAskOwnerTool(store);
          const opened = (yield* tool.handler({
            workItemId: "wi-100",
            gateId: "gate-100",
            kind: "approval",
            prompt: "Approve production deploy?",
            options: ["approve", "deny"],
          })) as AskOwnerToolOutput;

          const activeErr = yield* Effect.flip(
            tool.handler({
              workItemId: "wi-100",
              gateId: "gate-101",
              prompt: "Second concurrent question?",
            }),
          );

          const persisted = yield* store.getActiveDecisionGate("wi-100");
          return { opened, activeErr, persisted };
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(result.opened.gateId).toBe("gate-100");
      expect(result.opened.workItemId).toBe("wi-100");
      expect(result.opened.kind).toBe("approval");
      expect(result.opened.status).toBe("pending");
      expect(result.opened.options).toEqual(["approve", "deny"]);
      expect(result.persisted?.gateId).toBe("gate-100");

      expect(result.activeErr).toBeInstanceOf(ToolExecutionError);
      expect(result.activeErr.toolName).toBe(ASK_OWNER_TOOL_NAME);
      expect(result.activeErr.cause).toBeInstanceOf(DecisionGateConflictError);
      const conflict = result.activeErr.cause as DecisionGateConflictError;
      expect(conflict.reason).toBe("active-gate-exists");
    });

    it("fails cleanly via Effect.flip when WorkItem does not exist", async () => {
      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const tool = createAskOwnerTool(store);
          return yield* Effect.flip(
            tool.handler({
              workItemId: "wi-missing",
              prompt: "Should I proceed?",
            }),
          );
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(err).toBeInstanceOf(ToolExecutionError);
      expect(err.toolName).toBe(ASK_OWNER_TOOL_NAME);
      expect(err.cause).toBeInstanceOf(WorkItemNotFoundError);
    });

    it("fails cleanly via Effect.flip on invalid schema input", async () => {
      const err = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const tool = createAskOwnerTool(store);
          return yield* Effect.flip(
            tool.handler({
              workItemId: "wi-1",
              prompt: "",
              kind: "invalid-kind",
            }),
          );
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(err).toBeInstanceOf(ToolExecutionError);
      expect(err.toolName).toBe(ASK_OWNER_TOOL_NAME);
      expect(err.message).toContain("Invalid ask_owner arguments");
    });
  });

  describe("bot_send tool (single-hop BotSendService)", () => {
    it("delivers question with wakeup and uses defaultFromBotId", async () => {
      let wakeCount = 0;
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const botSend = yield* makeBotSendService({
            onWake: () => {
              wakeCount += 1;
            },
          });
          const tool = createBotSendTool(botSend, {
            defaultFromBotId: "bot-alpha",
          });

          const sent = (yield* tool.handler({
            toBotId: "bot-beta",
            kind: "question",
            body: "Can you verify the staging diff?",
          })) as BotSendToolOutput;

          const inbox = yield* botSend.getInbox("bot-beta");
          return { sent, inbox };
        }),
      );

      expect(result.sent.delivered).toBe(true);
      expect(result.sent.wokeTarget).toBe(true);
      expect(result.sent.passiveOnly).toBe(false);
      expect(result.sent.hopCount).toBe(1);
      expect(result.sent.kind).toBe("question");
      expect(wakeCount).toBe(1);
      expect(result.inbox.length).toBe(1);
      expect(result.inbox[0]?.fromBotId).toBe("bot-alpha");
    });

    it("keeps status messages strictly passive-only (never wakes target)", async () => {
      let preWakeCalls = 0;
      let wakeCalls = 0;
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const hooks = makeBotLifecycleHooks({
            preWake: () => {
              preWakeCalls += 1;
              return { action: "allow" };
            },
          });
          const botSend = yield* makeBotSendService({
            hooks,
            onWake: () => {
              wakeCalls += 1;
            },
          });
          const tool = createBotSendTool(botSend, {
            defaultFromBotId: "bot-alpha",
          });

          const sent = (yield* tool.handler({
            toBotId: "bot-beta",
            kind: "status",
            body: "Build passed on commit abc123.",
          })) as BotSendToolOutput;

          const inbox = yield* botSend.getInbox("bot-beta");
          return { sent, inbox };
        }),
      );

      expect(result.sent.delivered).toBe(true);
      expect(result.sent.passiveOnly).toBe(true);
      expect(result.sent.wokeTarget).toBe(false);
      expect(preWakeCalls).toBe(0);
      expect(wakeCalls).toBe(0);
      expect(result.inbox.length).toBe(1);
    });

    it("rejects multi-hop loops (hopCount >= 1 and non-empty originChain) via Effect.flip", async () => {
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const botSend = yield* makeBotSendService();
          const tool = createBotSendTool(botSend, {
            defaultFromBotId: "bot-beta",
          });

          const byHop = yield* Effect.flip(
            tool.handler({
              toBotId: "bot-gamma",
              kind: "handoff",
              body: "Pass along",
              hopCount: 1,
            }),
          );

          const byChain = yield* Effect.flip(
            tool.handler({
              toBotId: "bot-gamma",
              kind: "question",
              body: "Pass along again",
              originChain: ["bot-alpha"],
            }),
          );

          return { byHop, byChain };
        }),
      );

      expect(results.byHop).toBeInstanceOf(ToolExecutionError);
      expect(results.byHop.cause).toBeInstanceOf(BotSendError);
      expect((results.byHop.cause as BotSendError).reason).toBe("hop-limit-exceeded");

      expect(results.byChain).toBeInstanceOf(ToolExecutionError);
      expect(results.byChain.cause).toBeInstanceOf(BotSendError);
      expect((results.byChain.cause as BotSendError).reason).toBe("hop-limit-exceeded");
    });

    it("rejects self-send and missing fromBotId via Effect.flip", async () => {
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const botSend = yield* makeBotSendService();
          const toolNoDefault = createBotSendTool(botSend);

          const missingSender = yield* Effect.flip(
            toolNoDefault.handler({
              toBotId: "bot-beta",
              kind: "status",
              body: "Hello",
            }),
          );

          const selfSend = yield* Effect.flip(
            toolNoDefault.handler({
              fromBotId: "bot-alpha",
              toBotId: "bot-alpha",
              kind: "question",
              body: "Talking to myself",
            }),
          );

          return { missingSender, selfSend };
        }),
      );

      expect(results.missingSender).toBeInstanceOf(ToolExecutionError);
      expect(results.missingSender.toolName).toBe(BOT_SEND_TOOL_NAME);
      expect(results.missingSender.message).toContain("fromBotId");

      expect(results.selfSend).toBeInstanceOf(ToolExecutionError);
      expect(results.selfSend.cause).toBeInstanceOf(BotSendError);
      expect((results.selfSend.cause as BotSendError).reason).toBe("self-send-denied");
    });
  });

  describe("createBotTools", () => {
    it("bundles wait, ask_owner, and bot_send with valid builtin ToolDefinitions", async () => {
      const entries = await Effect.runPromise(
        Effect.gen(function* () {
          const waitService = yield* WaitService;
          const ledgerStore = yield* RunStoreService;
          const botSendService = yield* makeBotSendService();
          return createBotTools({
            waitService,
            ledgerStore,
            botSendService,
            defaultFromBotId: "bot-alpha",
          });
        }).pipe(Effect.provide(makeTestLayer())),
      );

      expect(entries.map((e) => e.definition.name)).toEqual([
        WAIT_TOOL_NAME,
        ASK_OWNER_TOOL_NAME,
        BOT_SEND_TOOL_NAME,
      ]);
      for (const entry of entries) {
        expect(entry.definition.source).toBe("builtin");
        expect(entry.definition.category).toBe("system");
        expect(entry.definition.parameters.length).toBeGreaterThan(0);
      }
    });
  });
});
