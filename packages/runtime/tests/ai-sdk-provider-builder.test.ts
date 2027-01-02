/**
 * Seam pin: `.withProvider("ai-sdk", { model })` reaches the bridge through the
 * builder → runtime → provider layer chain. Fake `LanguageModelV4` and
 * `LanguageModelV3` models script a tool call then an answer; the agent runs
 * the tool and finishes, and the model saw the tool on every call. A sub-agent
 * built from the same options (the second `providerModelParams` site) must
 * reach the same model.
 */
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/index.js";
import type { AiSdkLanguageModel, AiSdkLanguageModelV3, AiSdkLanguageModelV4 } from "@reactive-agents/llm-provider";

// The stream part unions are internal to the bridge; a test needs only their shapes.
type AiSdkStreamPartV3 = Awaited<ReturnType<AiSdkLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
type AiSdkStreamPartV4 = Awaited<ReturnType<AiSdkLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;

type Call = { readonly toolNames: readonly string[]; readonly promptRoles: readonly string[] };

/** A fake V4 model: call 1 asks for `echo`, call 2 answers with the tool's result. The kernel streams. */
const scriptedV4Model = (calls: Call[]): AiSdkLanguageModel => ({
  specificationVersion: "v4",
  provider: "fake.chat",
  modelId: "fake-scripted-v4-model",
  doGenerate: async () => ({
    content: [{ type: "text", text: "unused" }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    },
  }),
  doStream: async (options) => {
    calls.push({
      toolNames: (options.tools ?? []).map((t) => t.name),
      promptRoles: options.prompt.map((m) => m.role),
    });
    const sawToolResult = options.prompt.some((m) => m.role === "tool");
    const parts: AiSdkStreamPartV4[] = sawToolResult
      ? [
          { type: "text-delta", id: "t", delta: "The V4 echo said: pong" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "end_turn" },
            usage: {
              inputTokens: { total: 9, noCache: 9, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 4, text: 4, reasoning: 0 },
            },
          },
        ]
      : [
          { type: "tool-call", toolCallId: "call-v4-1", toolName: "echo", input: '{"text":"ping"}' },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_use" },
            usage: {
              inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 3, text: 3, reasoning: 0 },
            },
          },
        ];
    return {
      stream: new ReadableStream<AiSdkStreamPartV4>({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      }),
    };
  },
});

/** A fake V3 model: call 1 asks for `echo`, call 2 answers with the tool's result. */
const scriptedV3Model = (calls: Call[]): AiSdkLanguageModel => ({
  specificationVersion: "v3",
  provider: "fake.chat",
  modelId: "fake-scripted-v3-model",
  doGenerate: async () => ({
    content: [{ type: "text", text: "unused" }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    },
  }),
  doStream: async (options) => {
    calls.push({
      toolNames: (options.tools ?? []).map((t) => t.name),
      promptRoles: options.prompt.map((m) => m.role),
    });
    const sawToolResult = options.prompt.some((m) => m.role === "tool");
    const parts: AiSdkStreamPartV3[] = sawToolResult
      ? [
          { type: "text-delta", id: "t", delta: "The V3 echo said: pong" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "end_turn" },
            usage: {
              inputTokens: { total: 11, noCache: 6, cacheRead: 5, cacheWrite: 0 },
              outputTokens: { total: 4, text: 4, reasoning: 0 },
            },
          },
        ]
      : [
          { type: "tool-call", toolCallId: "call-v3-1", toolName: "echo", input: '{"text":"ping"}' },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_use" },
            usage: {
              inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 3, text: 3, reasoning: 0 },
            },
          },
        ];
    return {
      stream: new ReadableStream<AiSdkStreamPartV3>({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      }),
    };
  },
});

describe("withProvider('ai-sdk', { model })", () => {
  it("runs a tool-calling agent through a LanguageModelV4 AI SDK model", async () => {
    const calls: Call[] = [];
    let echoed: unknown;
    const agent = await ReactiveAgents.create()
      .withName("ai-sdk-v4-seam")
      .withProvider("ai-sdk", { model: scriptedV4Model(calls) })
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

  it("runs a tool-calling agent through a LanguageModelV3 AI SDK model", async () => {
    const calls: Call[] = [];
    let echoed: unknown;
    const agent = await ReactiveAgents.create()
      .withName("ai-sdk-v3-seam")
      .withProvider("ai-sdk", { model: scriptedV3Model(calls) })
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
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((c) => c.toolNames.includes("echo"))).toBe(true);
    expect(calls.at(-1)!.promptRoles).toContain("tool");
  }, 30_000);

  it("takes the model id from the model instance", async () => {
    const builder = ReactiveAgents.create()
      .withName("ai-sdk-v4-model-id")
      .withProvider("ai-sdk", { model: scriptedV4Model([]) });
    const config = builder.toConfig();
    expect(config.provider).toBe("ai-sdk");
    expect(config.model).toBe("fake-scripted-v4-model");
    // The model object (functions, credentials) never reaches the serialized config.
    expect(JSON.stringify(config)).not.toContain("doStream");

    const v3Builder = ReactiveAgents.create()
      .withName("ai-sdk-v3-model-id")
      .withProvider("ai-sdk", { model: scriptedV3Model([]) });
    const v3Config = v3Builder.toConfig();
    expect(v3Config.provider).toBe("ai-sdk");
    expect(v3Config.model).toBe("fake-scripted-v3-model");
    expect(JSON.stringify(v3Config)).not.toContain("doStream");
  });
});
