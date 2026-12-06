// Run: bun test packages/llm-provider/tests/litellm-cut-off-tool-calls.test.ts --timeout 15000
//
// LiteLLM speaks the OpenAI dialect: finish_reason "length" with tool_calls
// must report stopReason max_tokens on both paths, and a call whose arguments
// stop mid-JSON must be marked truncated. Before the fix complete() said
// tool_use and stream() sent no stop reason on content_complete.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { fetchStub } from "./helpers/fetch-stub.js";
import { Effect, Layer, Stream } from "effect";
import type { LLMService as LLMServiceType } from "../src/index.js";
import type { StreamEvent } from "../src/types.js";

const CUT_ARGS = '{"path":"a.ts","content":"export function b(';
const WHOLE_ARGS = '{"path":"a.ts"}';

let finishReason = "length";
let args = CUT_ARGS;

const sseStream = (frames: ReadonlyArray<string>): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
};

const originalFetch = globalThis.fetch;
const mockFetch = fetchStub(async (_url, init) => {
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { stream?: boolean }) : undefined;
  if (body?.stream) {
    const frames = [
      JSON.stringify({
        choices: [
          {
            delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "file-write", arguments: args } }] },
            finish_reason: null,
          },
        ],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] }),
    ];
    return new Response(sseStream(frames), { status: 200, statusText: "OK" });
  }
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: null,
            role: "assistant",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "file-write", arguments: args } }],
          },
          finish_reason: finishReason,
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2000, total_tokens: 2010 },
      model: "proxied",
    }),
    { status: 200, statusText: "OK" },
  );
});

let LiteLLMProviderLive: Layer.Layer<LLMServiceType>;
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMService: (typeof import("../src/index.js"))["LLMService"];

beforeAll(async () => {
  globalThis.fetch = mockFetch;
  const mod = await import("../src/index.js");
  LiteLLMProviderLive = mod.LiteLLMProviderLive as Layer.Layer<LLMServiceType>;
  LLMConfig = mod.LLMConfig;
  LLMService = mod.LLMService;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const baseConfig = {
  defaultProvider: "litellm" as const,
  defaultModel: "openai/gpt-4o-mini",
  embeddingConfig: {
    model: "text-embedding-3-small",
    dimensions: 3,
    provider: "openai" as const,
    batchSize: 100,
  },
  supportsPromptCaching: false,
  maxRetries: 1,
  timeoutMs: 30_000,
  defaultMaxTokens: 1024,
  defaultTemperature: 0.7,
};

const makeLayer = () =>
  LiteLLMProviderLive.pipe(Layer.provide(Layer.succeed(LLMConfig, baseConfig))) as Layer.Layer<
    LLMServiceType,
    unknown
  >;

const TOOLS = [
  { name: "file-write", description: "write a file", inputSchema: { type: "object", properties: {} } },
];

const runComplete = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], model: "openai/gpt-4o-mini", tools: TOOLS });
    }).pipe(Effect.provide(makeLayer())),
  );

const runStreamStop = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: "openai/gpt-4o-mini", tools: TOOLS });
      const events = Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
      const done = events.find((e) => e.type === "content_complete");
      return done?.type === "content_complete" ? done.stopReason : undefined;
    }).pipe(Effect.provide(makeLayer())),
  );

describe("LiteLLM: a cut-off reply reports max_tokens even with tool calls", () => {
  it("complete(): length + cut args -> max_tokens, call marked truncated", async () => {
    finishReason = "length";
    args = CUT_ARGS;
    const res = await runComplete();
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBe(true);
  }, 15000);

  it("complete(): length + whole args -> still max_tokens, call not marked", async () => {
    finishReason = "length";
    args = WHOLE_ARGS;
    const res = await runComplete();
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  it("complete(): tool_calls finish stays tool_use", async () => {
    finishReason = "tool_calls";
    args = WHOLE_ARGS;
    const res = await runComplete();
    expect(res.stopReason).toBe("tool_use");
  }, 15000);

  it("stream(): length -> content_complete stopReason max_tokens", async () => {
    finishReason = "length";
    args = CUT_ARGS;
    expect(await runStreamStop()).toBe("max_tokens");
  }, 15000);

  it("stream(): tool_calls finish -> content_complete stopReason tool_use", async () => {
    finishReason = "tool_calls";
    args = WHOLE_ARGS;
    expect(await runStreamStop()).toBe("tool_use");
  }, 15000);
});
