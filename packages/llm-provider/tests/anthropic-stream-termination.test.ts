// Run: bun test packages/llm-provider/tests/anthropic-stream-termination.test.ts --timeout 15000
//
// An Anthropic stream whose connection ends without a final message
// (no message_stop) must fail cleanly instead of hanging.
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Either, Layer, Stream } from "effect";
import type { StreamEvent } from "../src/types.js";

const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

let sendFinal = false;

const finalMessage = () => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "hello" }],
  model: "claude-sonnet-4-6",
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 2 },
});

// Mirrors the SDK: finalMessage (when the stream completed) then end.
const makeMockStream = () => {
  const obj: { on: (event: string, cb: (m?: unknown) => void) => unknown } = {
    on(event, cb) {
      if (event === "streamEvent") {
        setTimeout(() => cb({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } }), 0);
      }
      if (event === "finalMessage" && sendFinal) setTimeout(() => cb(finalMessage()), 5);
      if (event === "end") setTimeout(() => cb(), 10);
      return obj;
    },
  };
  return obj;
};

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = {
      create: mock(async () => finalMessage()),
      stream: () => makeMockStream(),
    };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let AnthropicProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMService: (typeof import("../src/index.js"))["LLMService"];
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  AnthropicProviderLive = mod.AnthropicProviderLive;
  LLMService = mod.LLMService;
  LLMConfig = mod.LLMConfig;
});

const makeLayer = () =>
  Layer.provide(
    AnthropicProviderLive,
    Layer.succeed(LLMConfig, {
      provider: "anthropic" as const,
      apiKey: "test-key",
      defaultModel: "claude-sonnet-4-6",
      defaultMaxTokens: 1024,
      defaultTemperature: 0.5,
      pricingRegistry: undefined,
    }),
  );

const collect = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }] });
      const events: StreamEvent[] = [];
      const outcome = yield* Stream.runForEach(s, (e) => Effect.sync(() => void events.push(e))).pipe(
        Effect.timeout("3 seconds"),
        Effect.either,
      );
      return { events, outcome };
    }).pipe(Effect.provide(makeLayer())),
  );

describe("Anthropic stream termination", () => {
  it("EOF without a final message: fails cleanly, does not hang", async () => {
    sendFinal = false;
    const { events, outcome } = await collect();
    expect(events.some((e) => e.type === "content_complete")).toBe(false);
    expect(Either.isLeft(outcome)).toBe(true);
    if (Either.isLeft(outcome)) {
      expect(String((outcome.left as { message?: string }).message)).toMatch(/ended|terminat|message_stop/i);
    }
  }, 15000);

  it("normal stream with a final message: unchanged", async () => {
    sendFinal = true;
    const { events, outcome } = await collect();
    expect(Either.isRight(outcome)).toBe(true);
    expect(events.filter((e) => e.type === "content_complete")).toHaveLength(1);
  }, 15000);
});
