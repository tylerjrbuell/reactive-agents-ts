// Run: bun run repo test packages/runtime/tests/chat-grounded-ids.test.ts
import { describe, expect, it } from "bun:test";
import { Context, Effect, Layer, ManagedRuntime } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { LLMService, TestLLMServiceLayer, type CompletionResponse } from "@reactive-agents/llm-provider";
import {
  identifierGroundingText,
  ungroundedIdentifiers,
  type KernelMessage,
} from "@reactive-agents/reasoning";
import { makeChatComplete } from "../src/agent/chat-capabilities.js";
import type { AgentResult } from "../src/builder/agent-result.js";
import { ChatEngine } from "../src/chat/engine.js";
import {
  assistantTurnOf,
  groundedIdsFromRunResult,
} from "../src/chat/history-hygiene.js";
import {
  createDurableChatSession,
  makeInMemoryRunStore,
} from "../src/index.js";

const FABRICATED_ID = "peer_1a2b3c4d5e6f7890";
const REAL_ID = "peer_8ce637ab97314e61";

describe("GH #611: groundedIds extraction on ChatMessage, ChatEngine, and ChatSession", () => {
  it("groundedIdsFromRunResult extracts only tool-observation IDs (including scratchpad full values) and returns [] when none", () => {
    // Prose-only / zero observations -> []
    expect(
      groundedIdsFromRunResult({
        metadata: {
          reasoningSteps: [
            { type: "thought", content: `Maybe it is ${FABRICATED_ID}` },
          ],
        },
      }),
    ).toEqual([]);

    // Tool observation returning real ID via scratchpad storedKey
    expect(
      groundedIdsFromRunResult({
        metadata: {
          reasoningSteps: [
            {
              type: "observation",
              content: "[stored: obs_1]",
              metadata: {
                storedKey: "obs_1",
                observationResult: { toolName: "send-message", success: true },
              },
            },
          ],
          scratchpad: {
            obs_1: `{"status":"sent","messageId":"${REAL_ID}"}`,
          },
        },
      }),
    ).toEqual([REAL_ID]);

    // assistantTurnOf attaches groundedIds when reasoningSteps are present
    const turnWithTool = assistantTurnOf({
      output: `Sent ${REAL_ID} (and hallucinated ${FABRICATED_ID})`,
      success: true,
      metadata: {
        reasoningSteps: [
          {
            type: "observation",
            content: `messageId=${REAL_ID}`,
            metadata: {
              observationResult: { toolName: "send-message", success: true },
            },
          },
        ],
      },
    });
    expect(turnWithTool.groundedIds).toEqual([REAL_ID]);
  });

  it("ChatEngine records groundedIds: [] on direct turns and tool-grounded IDs on tool turns", async () => {
    const engine = new ChatEngine(
      {
        complete: async () => ({
          message: `Sure, your messageId is ${FABRICATED_ID}.`,
          tokens: 20,
        }),
        runTask: async (): Promise<AgentResult> => ({
          output: `Dispatched message ${REAL_ID}.`,
          success: true,
          taskId: "t_tool_1",
          agentId: "a_1",
          metadata: {
            duration: 10,
            cost: 0,
            tokensUsed: 30,
            stepsCount: 2,
            reasoningSteps: [
              {
                type: "observation",
                content: `{"messageId":"${REAL_ID}"}`,
                metadata: {
                  observationResult: { toolName: "peer-send", success: true },
                },
              },
            ],
          },
        }),
      },
      { sessionId: "sess_611_engine" },
    );

    // Direct turn (no tools) -> groundedIds MUST be [] even though prose mentions FABRICATED_ID
    await engine.turn("Send a note", { useTools: false });
    const h1 = engine.history();
    expect(h1[1]?.role).toBe("assistant");
    expect(h1[1]?.groundedIds).toEqual([]);

    // Tool turn -> both ChatReply.groundedIds and ChatMessage.groundedIds carry REAL_ID only
    const toolReply = await engine.turn("Send it for real", { useTools: true });
    expect(toolReply.groundedIds).toEqual([REAL_ID]);
    const h2 = engine.history();
    expect(h2[3]?.role).toBe("assistant");
    expect(h2[3]?.groundedIds).toEqual([REAL_ID]);
  });

  it("ChatSession turn-1 fabricated ID is NOT grounded on turn 2, while turn-1 tool-returned real ID IS grounded on turn 2", async () => {
    const store = makeInMemoryRunStore();
    let seenTurn2Messages: readonly KernelMessage[] = [];
    let call = 0;

    const session = createDurableChatSession({
      sessionId: "sess_611_durable",
      store,
      staticSystemPrompt: "You are a messaging assistant.",
      executor: async (ctx) => {
        call += 1;
        if (call === 1) {
          // Turn 1: NO tool call ran, yet assistant fabricated FABRICATED_ID.
          return {
            output: `Done! Sent message ${FABRICATED_ID}.`,
          };
        }
        seenTurn2Messages = ctx.sessionMessages;
        // Turn 2: Real tool call returns REAL_ID.
        return {
          output: `Actually sent via tool: ${REAL_ID}.`,
          toolCalls: [
            {
              toolCallId: "tc_send_1",
              toolName: "peer-send",
              arguments: { body: "hello" },
              result: `{"ok":true,"messageId":"${REAL_ID}"}`,
            },
          ],
        };
      },
    });

    const t1 = await session.send("Send hello to Alice");
    expect(t1.groundedIds).toEqual([]);

    const t2 = await session.send("Verify the message ID");
    // Turn 2 receives turn 1's assistant message with groundedIds: []
    const groundingTurn2 = identifierGroundingText({
      steps: [],
      task: "Verify the message ID",
      initialMessages: seenTurn2Messages,
    });
    // Fabricated ID from turn 1 MUST NOT be grounded on turn 2!
    expect(
      ungroundedIdentifiers(`The ID was ${FABRICATED_ID}.`, groundingTurn2, "Verify the message ID"),
    ).toEqual([FABRICATED_ID]);

    // Turn 2's tool result grounded REAL_ID.
    expect(t2.groundedIds).toEqual([REAL_ID]);

    // Turn 3 projection: REAL_ID IS grounded, while FABRICATED_ID is STILL ungrounded!
    let seenTurn3Messages: readonly KernelMessage[] = [];
    const s3 = createDurableChatSession({
      sessionId: "sess_611_durable",
      store,
      staticSystemPrompt: "You are a messaging assistant.",
      executor: async (ctx) => {
        seenTurn3Messages = ctx.sessionMessages;
        return { output: `Confirmed ${REAL_ID}.` };
      },
    });
    await s3.send("Confirm the real ID");
    const groundingTurn3 = identifierGroundingText({
      steps: [],
      task: "Confirm the real ID",
      initialMessages: seenTurn3Messages,
    });
    expect(
      ungroundedIdentifiers(`Confirmed ${REAL_ID}.`, groundingTurn3, "Confirm the real ID"),
    ).toEqual([]);
    expect(
      ungroundedIdentifiers(`Confirmed ${FABRICATED_ID}.`, groundingTurn3, "Confirm the real ID"),
    ).toEqual([FABRICATED_ID]);
  });

  it("makeChatComplete propagates provider cacheReadInputTokens and cacheCreationInputTokens", async () => {
    const mockResponse: CompletionResponse = {
      content: "Cached reply",
      stopReason: "end_turn",
      usage: {
        inputTokens: 1200,
        outputTokens: 45,
        totalTokens: 1245,
        estimatedCost: 0.002,
        cacheReadInputTokens: 900,
        cacheCreationInputTokens: 250,
      },
      model: "claude-sonnet-4-6",
    };

    const mockLLM = TestLLMServiceLayer().pipe(
      Layer.map((ctx) =>
        Context.add(ctx, LLMService, {
          ...Context.get(ctx, LLMService),
          complete: () => Effect.succeed(mockResponse),
        }),
      ),
    );

    const rt = ManagedRuntime.make(Layer.mergeAll(EventBusLive, mockLLM));
    try {
      const complete = makeChatComplete(rt);
      const reply = await complete({
        messages: [{ role: "user", content: "hi" }],
        systemPrompt: "Be concise.",
      });
      expect(reply.message).toBe("Cached reply");
      expect(reply.cacheReadTokens).toBe(900);
      expect(reply.cacheCreationTokens).toBe(250);
    } finally {
      await rt.dispose();
    }
  });
});
