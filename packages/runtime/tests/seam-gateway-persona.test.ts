import { describe, expect, test } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { WebhookChannelAdapter, type TriggerAgentConfig } from "@reactive-agents/channels";
import { EventBusLive } from "@reactive-agents/core";
import { GatewayServiceLive, SchedulerServiceLive } from "@reactive-agents/gateway";
import { ObservabilityServiceLive } from "@reactive-agents/observability";
import { ReactiveAgents } from "../src/builder.js";
import { bootstrapGateway } from "../src/agent/gateway-bootstrap.js";
import type { ChatReply } from "../src/chat.js";
import { PersonaOptionError } from "../src/errors.js";
import { composePersonaToSystemPrompt } from "../src/builder/helpers.js";
import { gatewayAgentPromptPrefix, validateGatewayPersonas } from "../src/agent/gateway-persona.js";

const fullPersona = {
  role: "Support triager",
  background: "Ten years on call",
  instructions: "Label every ticket",
  tone: "calm",
  traits: ["precise", " direct "],
  responseStyle: "bullet-points",
} as const;

describe("seam: gateway agent persona prefix", () => {
  test("full persona renders like withPersona, after systemPrompt", () => {
    const prefix = gatewayAgentPromptPrefix({ systemPrompt: "SYS", persona: fullPersona });
    expect(prefix).toBe(
      "SYS\n\n" +
        "Role: Support triager\n\n" +
        "Background: Ten years on call\n\n" +
        "Instructions: Label every ticket\n\n" +
        "Tone: calm\n\n" +
        "Traits: precise, direct\n\n" +
        "Response style: bullet-points\n\n---\n\n",
    );
    // Same composer as .withPersona(): one rendering for every path.
    expect(prefix).toBe(`SYS\n\n${composePersonaToSystemPrompt(fullPersona, "x")}\n\n---\n\n`);
  });

  test("instructions-only persona keeps the prior prompt byte-for-byte", () => {
    // The pre-change formula: [systemPrompt, instructions].join("\n\n") + "\n\n---\n\n".
    expect(gatewayAgentPromptPrefix({ systemPrompt: "SYS", persona: { instructions: "Be brief" } })).toBe(
      "SYS\n\nBe brief\n\n---\n\n",
    );
    expect(gatewayAgentPromptPrefix({ persona: { name: "bot", instructions: "Be brief" } })).toBe(
      "Be brief\n\n---\n\n",
    );
    expect(gatewayAgentPromptPrefix({ systemPrompt: "SYS" })).toBe("SYS\n\n---\n\n");
    expect(gatewayAgentPromptPrefix({})).toBe("");
    expect(gatewayAgentPromptPrefix(undefined)).toBe("");
  });

  test("a persona without instructions is no longer dropped", () => {
    expect(gatewayAgentPromptPrefix({ persona: { role: "R", traits: ["  "] } })).toBe("Role: R\n\n---\n\n");
  });
});

describe("seam: gateway persona validation", () => {
  test("bad responseStyle on a trigger fails with PersonaOptionError naming the site", () => {
    const run = () =>
      validateGatewayPersonas({
        adapters: [],
        triggers: [
          {
            id: "t1",
            name: "t1",
            match: { type: "mention" },
            // Untyped caller (plain JS / JSON config).
            agent: { persona: JSON.parse('{"responseStyle":"haiku"}') },
          },
        ],
      });
    expect(run).toThrow(PersonaOptionError);
    expect(run).toThrow('withChannels().triggers["t1"].agent.persona');
  });

  test("bad traits on defaultAgent fails", () => {
    expect(() =>
      validateGatewayPersonas({
        adapters: [],
        defaultAgent: { persona: JSON.parse('{"traits":"curious"}') },
      }),
    ).toThrow("withChannels().defaultAgent.persona");
  });

  test("start() rejects a bad persona synchronously", async () => {
    const agent = await ReactiveAgents.create()
      .withName("gw-bad-persona")
      .withProvider("test")
      .withTestScenario([{ text: "FINAL ANSWER: x" }])
      .withGateway({ heartbeat: { intervalMs: 999_999, policy: "adaptive" } })
      .withChannels({
        adapters: [new WebhookChannelAdapter({ id: "hook-bad", platform: "telegram-bot" })],
        defaultAgent: { persona: JSON.parse('{"responseStyle":"haiku"}') },
      })
      .build();
    expect(() => agent.start()).toThrow(PersonaOptionError);
    await agent.dispose();
  });
});

/**
 * Drives the real bootstrap (TriggerRegistry -> SessionBridge -> agentFactory)
 * with a capturing session, so the pin reads the exact message the gateway
 * agent receives. (The one-turn-per-message pin for a full `agent.start()`
 * lives in seam-channel-single-consumer.test.ts.)
 */
const chatThroughBootstrap = async (
  agent: TriggerAgentConfig,
  content: string | readonly string[],
  expectedChats = 1,
): Promise<readonly string[]> => {
  const contents = typeof content === "string" ? [content] : content;
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      GatewayServiceLive({
        accessControl: { mode: "chat", accessPolicy: "open", unknownSenderAction: "skip", sessionTtlDays: 30 },
      }),
      SchedulerServiceLive({ agentId: "gw-persona" }),
      EventBusLive,
      ObservabilityServiceLive(),
    ).pipe(Layer.orDie),
  );
  const webhook = new WebhookChannelAdapter({
    id: "hook-persona",
    platform: "telegram-bot",
    allowUnsigned: true,
    onResponse: async () => {},
  });
  const sent: string[] = [];
  const result = await bootstrapGateway({
    runtime,
    gatewayIntervalMs: 999_999,
    channelsConfig: {
      adapters: [webhook],
      triggers: [{ id: "t-persona", name: "persona", match: { type: "keyword", patterns: ["hi"] }, agent }],
    },
    createSession: () => ({
      chat: async (message: string): Promise<ChatReply> => {
        sent.push(message);
        return { message: "ok" };
      },
    }),
  });
  expect(result.ok).toBe(true);
  for (const [i, text] of contents.entries()) {
    await Effect.runPromise(
      webhook.handleRequest({
        body: JSON.stringify({ id: i === 0 ? "m-p" : `m-p-${i}`, content: text, channelId: "dm-1", senderId: "user-1" }),
        headers: {},
      }),
    );
  }
  const deadline = Date.now() + 5000;
  while (sent.length < expectedChats && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if (result.ok) await result.channelAdaptersCleanup?.();
  await runtime.dispose();
  return sent;
};

describe("seam: gateway persona reaches the agent prompt", () => {
  test("trigger persona reaches the gateway agent's message, composed like withPersona", async () => {
    const sent = await chatThroughBootstrap({ systemPrompt: "SYS", persona: fullPersona }, "hi");
    expect(sent).toEqual([`SYS\n\n${composePersonaToSystemPrompt(fullPersona, "x")}\n\n---\n\nhi`]);
    expect(sent[0]).toContain("Response style: bullet-points");
    expect(sent[0]).toContain("Traits: precise, direct");
  }, 20000);

  test("instructions-only trigger persona: message byte-equal to before", async () => {
    const sent = await chatThroughBootstrap({ systemPrompt: "SYS", persona: { instructions: "Be brief" } }, "hi");
    expect(sent).toEqual(["SYS\n\nBe brief\n\n---\n\nhi"]);
  }, 20000);

  test("a bad persona from derive() rejects that turn; the next message still runs", async () => {
    const sent = await chatThroughBootstrap(
      {
        systemPrompt: "SYS",
        // derive() runs per message, after the start() check: an untyped caller can return anything.
        derive: (msg) => (msg.content.includes("bad") ? { persona: JSON.parse('{"responseStyle":"haiku"}') } : {}),
      },
      ["hi bad", "hi"],
    );
    // Same conversation, so the turns run in order: "hi" lands only after "hi bad" was handled.
    expect(sent).toEqual(["SYS\n\n---\n\nhi"]);
    expect(sent.join("")).not.toContain("haiku");
  }, 20000);
});
