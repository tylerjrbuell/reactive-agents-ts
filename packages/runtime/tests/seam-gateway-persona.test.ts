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
 * agent receives. (A full `agent.start()` run cannot be pinned through a
 * scripted scenario: the legacy gateway-driver subscriber also runs a chat
 * turn for the same inbound message and advances the shared scenario cursor.)
 */
const chatThroughBootstrap = async (
  agent: TriggerAgentConfig,
  content: string,
): Promise<readonly string[]> => {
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
  await Effect.runPromise(
    webhook.handleRequest({
      body: JSON.stringify({ id: "m-p", content, channelId: "dm-1", senderId: "user-1" }),
      headers: {},
    }),
  );
  const deadline = Date.now() + 5000;
  while (sent.length === 0 && Date.now() < deadline) {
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
});
