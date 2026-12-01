/**
 * Seam pin: one consumer per inbound channel message.
 *
 * The channel router publishes `ChannelMessageReceived` (with `adapterId`) AND runs the message
 * itself. The legacy gateway-driver subscriber consumes the same event; if it also started a chat
 * run, every routed message ran twice, bypassing the router's access decision and meters
 * (2026-11-12 Telegram trace diagnosis, gap G2). The legacy subscriber must skip adapters the router
 * owns, and must not tell the model to call an MCP send tool for a native adapter (gap G1).
 * The trigger path (`withChannels` without `routes`) publishes the same event through
 * ChannelService, so its adapters are owned too (2026-12-01: one message ran two LLM calls).
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, ManagedRuntime, Queue, Stream } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import type {
  ChannelAdapter,
  ConnectionState,
  DeliveryReceipt,
  InboundEnvelope,
  OutboundMessage,
} from "@reactive-agents/channels";
import { ReactiveAgents } from "../src/builder.js";
import {
  subscribeChannelHandler,
  channelOwnedAdapterIds,
  type SubscribeChannelHandlerDeps,
} from "../src/agent/gateway-driver.js";
import { channelOutboundToolGuidance } from "../src/gateway-context-formatting.js";

type Call = { sender: string; message: string; mcpServer: string; adapterBacked: boolean | undefined };

const harness = async (owned: ReadonlySet<string> | undefined) => {
  const runtime = ManagedRuntime.make(Layer.mergeAll(EventBusLive));
  const eb = await runtime.runPromise(EventBus);
  const calls: Call[] = [];
  const deps: SubscribeChannelHandlerDeps = {
    eb,
    gw: { processEvent: () => Effect.succeed({ action: "execute" as const }) } as never,
    glog: () => {},
    channelMode: "chat" as const,
    channelOutboundToolGuidance,
    queue: { enqueue: () => {}, defer: async () => {}, submit: async () => undefined } as never,
    chatManager: {
      handleMessage: async (sender: string, message: string, _p: string, mcpServer: string, _e: unknown, adapterBacked?: boolean) => {
        calls.push({ sender, message, mcpServer, adapterBacked });
      },
    } as never,
    runtime,
    agentId: "a",
    getStopped: () => false,
    incrementChatTurns: () => {},
    ...(owned ? { channelOwnedAdapterIds: owned } : {}),
  };
  const unsub = await subscribeChannelHandler(deps);
  const publish = async (extra: { adapterId?: string }, message: string) => {
    await runtime.runPromise(
      eb.publish({
        _tag: "ChannelMessageReceived",
        sender: "u1",
        platform: "telegram",
        message,
        timestamp: Date.now(),
        mcpServer: extra.adapterId ?? "signal",
        ...extra,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
  };
  return { calls, publish, stop: async () => { unsub(); await runtime.dispose(); } };
};

describe("legacy gateway subscriber vs the channel router", () => {
  it("does NOT run a chat turn for a channel-owned adapter", async () => {
    const h = await harness(new Set(["ch-routed"]));
    await h.publish({ adapterId: "ch-routed" }, "hello routed");
    expect(h.calls).toEqual([]);
    await h.stop();
  });

  it("still runs a chat turn for an adapter the router does not own, without MCP send guidance flag off", async () => {
    const h = await harness(new Set(["ch-routed"]));
    await h.publish({ adapterId: "ch-legacy-native" }, "hello native");
    expect(h.calls).toEqual([{ sender: "u1", message: "hello native", mcpServer: "ch-legacy-native", adapterBacked: true }]);
    await h.stop();
  });

  it("MCP-sourced messages (no adapterId) keep the legacy path and MCP guidance", async () => {
    const h = await harness(new Set(["ch-routed"]));
    await h.publish({}, "hello mcp");
    expect(h.calls).toEqual([{ sender: "u1", message: "hello mcp", mcpServer: "signal", adapterBacked: false }]);
    await h.stop();
  });

  it("channelOwnedAdapterIds: every withChannels adapter, routed or trigger path", () => {
    const adapters = [{ id: "ch-a" }, { id: "ch-b" }];
    // Routed: the router consumes the message.
    const routed = { routes: [{}], adapters };
    expect([...channelOwnedAdapterIds(routed)]).toEqual(["ch-a", "ch-b"]);
    // Trigger path (no routes): ChannelService consumes it. Was [] before 2026-12-01, so every
    // trigger-path message also ran a second, persona-less chat turn here.
    expect([...channelOwnedAdapterIds({ adapters })]).toEqual(["ch-a", "ch-b"]);
    expect([...channelOwnedAdapterIds(undefined)]).toEqual([]);
  });
});

/** Canonical adapter driven by an in-memory queue; records every reply sent through it. */
const makeQueueAdapter = (id: string) => {
  const sent: OutboundMessage[] = [];
  const queue = Effect.runSync(Queue.unbounded<InboundEnvelope>());
  const connected: ConnectionState = { status: "connected" };
  const adapter: ChannelAdapter = {
    id,
    platform: "signal",
    capabilities: { threads: false, attachments: false, markdown: false, receipts: false, groups: false },
    inbound: Stream.fromQueue(queue),
    state: Stream.make(connected),
    currentState: Effect.succeed(connected),
    start: () => Effect.void,
    send: (message) =>
      Effect.sync((): DeliveryReceipt => {
        sent.push(message);
        return { messageId: `r-${sent.length}`, adapterId: id, platform: "signal", status: "sent", sentAt: Date.now() };
      }),
  };
  const push = (text: string) =>
    Effect.runPromise(
      Queue.offer(queue, {
        id: "m-1",
        conversation: { channelId: "dm-1", isGroup: false },
        sender: { platform: "signal", userId: "user-1" },
        text,
        attachments: [],
        mentionsSelf: true,
        isEcho: false,
        receivedAt: Date.now(),
      }),
    );
  return { adapter, sent, push };
};

describe("legacy trigger path (withChannels triggers, no routes): one consumer per message", () => {
  it("one inbound message runs exactly one agent run, owned by the trigger path", async () => {
    const fake = makeQueueAdapter("ch-trigger");
    const agent = await ReactiveAgents.create()
      .withName("ch-trigger-single")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: pong" }])
      .withGateway({
        heartbeat: { intervalMs: 999_999, policy: "adaptive" },
        accessControl: { accessPolicy: "open" },
      })
      .withChannels({
        adapters: [fake.adapter],
        triggers: [{ id: "t-hi", name: "hi", match: { type: "keyword", patterns: ["hi"] }, agent: {} }],
      })
      .build();
    const tags: string[] = [];
    const unsub = await agent.subscribe((e) => {
      tags.push(e._tag);
    });
    const handle = agent.start();
    await new Promise((r) => setTimeout(r, 100));
    await fake.push("hi");
    const deadline = Date.now() + 5000;
    while (fake.sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    // Leave room for a second consumer's run to land before counting.
    await new Promise((r) => setTimeout(r, 500));
    const summary = await handle.stop();
    unsub();
    const count = (tag: string) => tags.filter((t) => t === tag).length;

    expect(count("ChannelMessageReceived")).toBe(1);
    // Trigger path (ChannelService -> SessionBridge) ran the turn and replied through the adapter.
    expect(count("TriggerFired")).toBe(1);
    expect(fake.sent.length).toBe(1);
    // The legacy gateway-driver subscriber ran no chat turn of its own.
    expect(summary.chatTurns).toBe(0);
    // One model call for one message (was 2: the trigger turn plus the subscriber's own turn).
    expect(count("LLMRequestCompleted")).toBe(1);
    await agent.dispose();
  }, 20000);
});

describe("outbound tool guidance by channel kind", () => {
  it("a native adapter gets no 'call an MCP send tool' instruction", () => {
    expect(channelOutboundToolGuidance({ mcpServer: "ch-d6d3de1f", sender: "u1", adapterBacked: true })).toBe("");
  });

  it("an MCP channel keeps the send-tool instruction", () => {
    const g = channelOutboundToolGuidance({ mcpServer: "signal", sender: "u1" });
    expect(g).toContain('starts with "signal/"');
  });
});
