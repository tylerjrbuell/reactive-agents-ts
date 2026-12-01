import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { WebhookChannelAdapter } from "@reactive-agents/channels";
import { EventBus } from "@reactive-agents/core";
import { ReactiveAgents } from "../src/builder.js";

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!cond() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 5));
};

describe("agent.channelStatus() / gatewayStatus().inboundQueue", () => {
  test("channelStatus() is null before start, a snapshot after, and inboundQueue rides gatewayStatus", async () => {
    const webhook = new WebhookChannelAdapter({ id: "hook-status", platform: "telegram-bot", allowUnsigned: true });
    const agent = await ReactiveAgents.create()
      .withName("ch-status")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withGateway({
        heartbeat: { intervalMs: 999_999, policy: "adaptive" },
        queue: { capacity: 7, overflow: "drop-newest" },
      })
      .withChannels({ adapters: [webhook], defaultAgent: {} })
      .build();

    expect(agent.channelStatus()).toBeNull();
    expect((await agent.gatewayStatus())?.inboundQueue).toBeUndefined();

    const handle = agent.start();
    await waitFor(() => agent.channelStatus() !== null);
    const snap = agent.channelStatus();
    expect(snap).not.toBeNull();
    expect(snap!.adapters.map((a) => a.id)).toContain("hook-status");

    const status = await agent.gatewayStatus();
    expect(status?.inboundQueue).toEqual({
      ready: 0,
      deferred: 0,
      capacity: 7,
      overflow: "drop-newest",
      dropped: 0,
    });

    await handle.stop();
    await agent.dispose();
  }, 20000);

  // Native `.withChannels()` adapters are consumed by the channel layer, not this queue (one turn
  // per message, seam-channel-single-consumer.test.ts). The queue's channel producer is the MCP
  // channel notification path: `ChannelMessageReceived` with no `adapterId`.
  test("a burst past capacity shows up as inboundQueue.dropped on the live agent", async () => {
    const agent = await ReactiveAgents.create()
      .withName("ch-burst")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: ok" }])
      .withGateway({
        heartbeat: { intervalMs: 999_999, policy: "adaptive" },
        accessControl: { accessPolicy: "open", mode: "task" },
        queue: { capacity: 1, overflow: "drop-newest" },
      })
      .build();
    const handle = agent.start();
    let live = false;
    const t0 = Date.now();
    while (!live && Date.now() - t0 < 5000) {
      live = (await agent.gatewayStatus())?.inboundQueue !== undefined;
      if (!live) await new Promise((r) => setTimeout(r, 5));
    }
    // The channel subscription is wired right after the queue goes live.
    await new Promise((r) => setTimeout(r, 100));
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        agent.runtime.runPromise(
          Effect.flatMap(EventBus, (eb) =>
            eb.publish({
              _tag: "ChannelMessageReceived",
              sender: `u${i}`,
              platform: "signal",
              message: "hi",
              timestamp: Date.now(),
              mcpServer: "signal",
            }),
          ),
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 300));
    const q = (await agent.gatewayStatus())?.inboundQueue;
    expect(q?.capacity).toBe(1);
    expect(q?.dropped).toBeGreaterThan(0);
    expect(q?.ready).toBeLessThanOrEqual(1);
    await handle.stop();
    await agent.dispose();
  }, 30000);
});
