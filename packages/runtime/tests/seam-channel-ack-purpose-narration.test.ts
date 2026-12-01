// Run: bun test packages/runtime/tests/seam-channel-ack-purpose-narration.test.ts
//
// Seam pin: (1) the model ack side call is a traced llm-exchange stamped purpose "ack" (not
// "synthesize"); (2) every channel-routed agent's system prompt carries the one-line narration
// instruction so the default narration ack has pre-tool text to forward, and a plain (non-channel)
// agent's does not.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { OpenSessionRequest, RoutedTurn } from "@reactive-agents/channels";
import { makeChannelAgentResolver } from "../src/agent/channel-router-resolver.js";
import { CHANNEL_NARRATION_ENVIRONMENT, makeAcknowledge, toChannelHandle } from "../src/agent/channel-ack-ports.js";
import { ReactiveAgents } from "../src/builder.js";

type Agent = Awaited<ReturnType<ReturnType<typeof ReactiveAgents.create>["build"]>>;

const NUDGE = "If you need tools, first say in one short sentence what you are about to do.";

const req: OpenSessionRequest = {
  routeId: "r-narr",
  role: "owner",
  target: { agentId: "a" },
  toolExposure: { _tag: "AgentDefault" },
  conversationKey: "chat-narr",
  stateless: false,
};

const turn = (onProgress?: (t: string) => void): RoutedTurn => ({
  text: "fix the bug",
  parts: [],
  taskId: "t1",
  sender: { platform: "telegram", userId: "1" },
  approval: { request: () => Effect.succeed("denied" as const) },
  message: {
    id: "m1",
    platform: "telegram",
    channelId: "chat-narr",
    senderId: "1",
    content: "fix the bug",
    metadata: {},
    timestamp: new Date(0),
  },
  ...(onProgress ? { onProgress } : {}),
});

const builder = (name: string) =>
  ReactiveAgents.create().withName(name).withProvider("test").withTestScenario([{ text: "FINAL ANSWER: ok" }]);

/** System prompts of every traced exchange on the agent's bus, recorded from now on. */
const recordExchanges = async (agent: Agent) => {
  const seen: Array<{ purpose: string | undefined; systemPrompt: string | undefined }> = [];
  await agent.subscribe("LLMExchangeEmitted", (e) => {
    seen.push({ purpose: e.purpose, systemPrompt: e.systemPrompt });
  });
  return seen;
};

describe("channel ack purpose + narration nudge", () => {
  test("the model ack publishes an llm-exchange with purpose 'ack'", async () => {
    const agent = await ReactiveAgents.create()
      .withName("ack-purpose")
      .withProvider("test")
      .withTestScenario([{ text: "On it." }])
      .build();
    const seen = await recordExchanges(agent);
    const out = await Effect.runPromise(makeAcknowledge(toChannelHandle(agent).complete!)(turn()));
    expect(out).toEqual({ text: "On it." });
    expect(seen.map((s) => s.purpose)).toEqual(["ack"]);
    await agent.dispose();
  });

  test("the nudge is one short domain-neutral line", () => {
    expect(Object.values(CHANNEL_NARRATION_ENVIRONMENT)).toEqual([NUDGE]);
  });

  test("a channel-routed agent's system prompt carries the nudge; a plain agent's does not", async () => {
    const channelSeen: Array<{ purpose: string | undefined; systemPrompt: string | undefined }> = [];
    const resolver = makeChannelAgentResolver({
      agents: { a: () => builder("narr-channel") },
      persist: false,
      build: async (b) => {
        const agent = await b.build();
        await agent.subscribe("LLMExchangeEmitted", (e) => {
          channelSeen.push({ purpose: e.purpose, systemPrompt: e.systemPrompt });
        });
        return toChannelHandle(agent);
      },
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* resolver.open(req);
          yield* session.send(turn(() => undefined));
        }),
      ),
    );
    await Effect.runPromise(resolver.disposeAll);
    const think = channelSeen.filter((s) => s.purpose === "think");
    expect(think.length).toBeGreaterThan(0);
    expect(think[0]!.systemPrompt).toContain(NUDGE);

    const plain = await builder("narr-plain").build();
    const plainSeen = await recordExchanges(plain);
    await plain.run("fix the bug");
    const plainThink = plainSeen.filter((s) => s.purpose === "think");
    expect(plainThink.length).toBeGreaterThan(0);
    expect(plainThink[0]!.systemPrompt).not.toContain(NUDGE);
    await plain.dispose();
  });
});
