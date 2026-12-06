// Run: bun test packages/llm-provider/tests/gemini-cut-off-tool-calls.test.ts --timeout 15000
//
// A reply cut off at the output budget (finishReason MAX_TOKENS) must report
// stopReason max_tokens on both paths even when it carries a functionCall,
// and the last call must be marked truncated. Before the fix gemini.ts said
// tool_use whenever function calls were present and end_turn otherwise.
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";

const realGenaiModule: Record<string, unknown> = {
  ...(await import("@google/genai")),
};
afterAll(() => {
  mock.module("@google/genai", () => realGenaiModule);
});

let finishReason = "MAX_TOKENS";
let withCall = true;

const fc = { name: "file-write", args: { path: "a.ts" } };

const mockGenerateContent = mock(async () => ({
  text: withCall ? "" : "partial answer",
  functionCalls: withCall ? [fc] : undefined,
  candidates: [
    {
      finishReason,
      content: { parts: withCall ? [{ functionCall: fc }] : [{ text: "partial answer" }] },
    },
  ],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2000 },
}));

const mockGenerateContentStream = mock(async (_opts: unknown) =>
  (async function* () {
    yield {
      candidates: [
        {
          finishReason,
          content: { parts: withCall ? [{ functionCall: fc }] : [{ text: "partial answer" }] },
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2000 },
    };
  })(),
);

mock.module("@google/genai", () => ({
  GoogleGenAI: class MockGoogleGenAI {
    models = {
      generateContent: mockGenerateContent,
      generateContentStream: mockGenerateContentStream,
      embedContent: async () => ({ embeddings: [{ values: [0.1, 0.2] }] }),
    };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";
import type { StreamEvent } from "../src/types.js";

let GeminiProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMService: (typeof import("../src/index.js"))["LLMService"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  GeminiProviderLive = mod.GeminiProviderLive as EffectLayer.Layer<LLMServiceType>;
  LLMConfig = mod.LLMConfig;
  LLMService = mod.LLMService;
});

const MODEL = "gemini-2.5-flash";

const makeLayer = () =>
  GeminiProviderLive.pipe(
    Layer.provide(
      Layer.succeed(
        LLMConfig,
        LLMConfig.of({
          defaultProvider: "gemini",
          defaultModel: MODEL,
          googleApiKey: "test-key",
          embeddingConfig: {
            model: "gemini-embedding-001",
            dimensions: 4,
            provider: "openai",
            batchSize: 100,
          },
          supportsPromptCaching: false,
          maxRetries: 0,
          timeoutMs: 30_000,
          defaultMaxTokens: 1024,
          defaultTemperature: 0.7,
        }),
      ),
    ),
  );

const TOOLS = [
  { name: "file-write", description: "write a file", inputSchema: { type: "object", properties: {} } },
];

const runComplete = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], model: MODEL, tools: TOOLS });
    }).pipe(Effect.provide(makeLayer())),
  );

const runStreamStop = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: MODEL, tools: TOOLS });
      const events = Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
      const done = events.find((e) => e.type === "content_complete");
      return done?.type === "content_complete" ? done.stopReason : undefined;
    }).pipe(Effect.provide(makeLayer())),
  );

describe("Gemini: a cut-off reply reports max_tokens even with tool calls", () => {
  it("complete(): MAX_TOKENS + functionCall -> max_tokens, call marked truncated", async () => {
    finishReason = "MAX_TOKENS";
    withCall = true;
    const res = await runComplete();
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBe(true);
  }, 15000);

  it("complete(): MAX_TOKENS with text only -> max_tokens", async () => {
    finishReason = "MAX_TOKENS";
    withCall = false;
    const res = await runComplete();
    expect(res.stopReason).toBe("max_tokens");
  }, 15000);

  it("complete(): STOP + functionCall stays tool_use, call not marked", async () => {
    finishReason = "STOP";
    withCall = true;
    const res = await runComplete();
    expect(res.stopReason).toBe("tool_use");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  it("stream(): MAX_TOKENS + functionCall -> content_complete stopReason max_tokens", async () => {
    finishReason = "MAX_TOKENS";
    withCall = true;
    expect(await runStreamStop()).toBe("max_tokens");
  }, 15000);

  it("stream(): STOP + functionCall -> content_complete stopReason tool_use", async () => {
    finishReason = "STOP";
    withCall = true;
    expect(await runStreamStop()).toBe("tool_use");
  }, 15000);
});
