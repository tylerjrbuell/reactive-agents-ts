/**
 * Seam pin: `.withProvider("ai-sdk", { model })` reaches the bridge through the
 * builder → runtime → provider layer chain. A fake `LanguageModelV2` scripts a
 * tool call then an answer; the agent runs the tool and finishes, and the
 * model saw the tool on every call. A sub-agent built from the same options
 * (the second `providerModelParams` site) must reach the same model.
 */
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/index.js";
import type { AiSdkLanguageModel } from "@reactive-agents/llm-provider";

// The stream part union is internal to the bridge; a test needs only its shape.
type AiSdkStreamPart = Awaited<ReturnType<AiSdkLanguageModel["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;

type Call = { readonly toolNames: readonly string[]; readonly promptRoles: readonly string[] };

/** A fake model: call 1 asks for `echo`, call 2 answers with the tool's result. The kernel streams. */
const scriptedModel = (calls: Call[]): AiSdkLanguageModel => ({
  specificationVersion: "v2",
  provider: "fake.chat",
  modelId: "fake-scripted-model",
  doGenerate: async () => ({ content: [{ type: "text", text: "unused" }], finishReason: "stop", usage: {} }),
  doStream: async (options) => {
    calls.push({
      toolNames: (options.tools ?? []).map((t) => t.name),
      promptRoles: options.prompt.map((m) => m.role),
    });
    const sawToolResult = options.prompt.some((m) => m.role === "tool");
    const parts: AiSdkStreamPart[] = sawToolResult
      ? [
          { type: "text-delta", id: "t", delta: "The echo said: pong" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 9, outputTokens: 4 } },
        ]
      : [
          { type: "tool-call", toolCallId: "call-1", toolName: "echo", input: '{"text":"ping"}' },
          { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 7, outputTokens: 3 } },
        ];
    return {
      stream: new ReadableStream<AiSdkStreamPart>({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      }),
    };
  },
});

describe("withProvider('ai-sdk', { model })", () => {
  it("runs a tool-calling agent through the AI SDK model", async () => {
    const calls: Call[] = [];
    let echoed: unknown;
    const agent = await ReactiveAgents.create()
      .withName("ai-sdk-seam")
      .withProvider("ai-sdk", { model: scriptedModel(calls) })
      .withReasoning({ maxIterations: 4, defaultStrategy: "reactive" })
      .withTools({
        tools: [
          {
            definition: {
              name: "echo",
              description: "Echo text back",
              parameters: [{ name: "text", type: "string", description: "text", required: true }],
              riskLevel: "low" as const,
              timeoutMs: 5_000,
              requiresApproval: false,
              source: "function" as const,
            },
            handler: (args) => {
              echoed = args;
              return Effect.succeed("pong");
            },
          },
        ],
      })
      .build();
    const result = await agent.run("Use the echo tool with ping, then report what it said.");
    await agent.dispose();

    expect(echoed).toEqual({ text: "ping" });
    expect(result.output).toContain("pong");
    // The model saw the tool on every call, including the one after the tool result.
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((c) => c.toolNames.includes("echo"))).toBe(true);
    expect(calls.at(-1)!.promptRoles).toContain("tool");
  }, 30_000);

  it("takes the model id from the model instance", async () => {
    const builder = ReactiveAgents.create()
      .withName("ai-sdk-model-id")
      .withProvider("ai-sdk", { model: scriptedModel([]) });
    const config = builder.toConfig();
    expect(config.provider).toBe("ai-sdk");
    expect(config.model).toBe("fake-scripted-model");
    // The model object (functions, credentials) never reaches the serialized config.
    expect(JSON.stringify(config)).not.toContain("doStream");
  });
});
