// Run: bun test packages/llm-provider/tests/gemini-stream-termination.test.ts --timeout 15000
//
// A Gemini stream cut before any finishReason must not dispatch its tool
// calls: a half-delivered turn is not a tool_use. It fails with a stream
// termination error instead. A stream that finishes properly is unchanged.
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Either, Layer, Stream } from "effect";

const realGenaiModule: Record<string, unknown> = {
  ...(await import("@google/genai")),
};
afterAll(() => {
  mock.module("@google/genai", () => realGenaiModule);
});

let finishReason: string | undefined;

const fc = { name: "file-write", args: { path: "a.ts" } };

const mockGenerateContentStream = mock(async (_opts: unknown) =>
  (async function* () {
    yield {
      candidates: [
        {
          ...(finishReason ? { finishReason } : {}),
          // Visible text first: once a stream has emitted, the retry wrapper
          // surfaces the failure at once instead of re-sending (backoff).
          content: { parts: [{ text: "writing the file" }, { functionCall: fc }] },
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    };
  })(),
);

mock.module("@google/genai", () => ({
  GoogleGenAI: class MockGoogleGenAI {
    models = {
      generateContent: mock(async () => ({})),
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
          embeddingConfig: { model: "gemini-embedding-001", dimensions: 4, provider: "openai", batchSize: 100 },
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

const collect = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: MODEL, tools: TOOLS });
      const events: StreamEvent[] = [];
      const outcome = yield* Stream.runForEach(s, (e) => Effect.sync(() => void events.push(e))).pipe(
        Effect.timeout("3 seconds"),
        Effect.either,
      );
      return { events, outcome };
    }).pipe(Effect.provide(makeLayer())),
  );

describe("Gemini stream termination", () => {
  it("cut stream (no finishReason) with a functionCall: no tool_use, fails cleanly", async () => {
    finishReason = undefined;
    const { events, outcome } = await collect();
    expect(events.some((e) => e.type === "tool_use_start" || e.type === "tool_use_delta")).toBe(false);
    expect(
      events.some((e) => e.type === "content_complete" && e.stopReason === "tool_use"),
    ).toBe(false);
    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(String((outcome.left as { message?: string }).message)).toMatch(/finishReason|terminat/i);
    }
  }, 15000);

  it("finished stream (STOP) with a functionCall: unchanged tool_use", async () => {
    finishReason = "STOP";
    const { events, outcome } = await collect();
    expect(Either.isRight(outcome)).toBe(true);
    expect(events.filter((e) => e.type === "tool_use_start")).toHaveLength(1);
    const done = events.find((e) => e.type === "content_complete");
    expect(done?.type === "content_complete" ? done.stopReason : undefined).toBe("tool_use");
  }, 15000);
});
