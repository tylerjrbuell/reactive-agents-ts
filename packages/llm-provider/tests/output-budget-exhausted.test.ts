// Run: bun run repo test packages/llm-provider/tests/output-budget-exhausted.test.ts
//
// GH #357: a max_tokens stop with no content is a typed, recoverable failure
// (LLMOutputBudgetExhaustedError) carrying stopReason, maxTokens and
// outputTokens, so the kernel can name it and raise the budget. Refusal keeps
// the generic LLMError. Anthropic complete() and stream().
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";

const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

type RawContent = Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
let current: { content: RawContent; stop_reason: string; output_tokens: number } = {
  content: [],
  stop_reason: "max_tokens",
  output_tokens: 0,
};
const finalOf = () => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: current.content,
  model: "claude-sonnet-4-6",
  stop_reason: current.stop_reason,
  usage: { input_tokens: 10, output_tokens: current.output_tokens },
});

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = {
      create: mock(async () => finalOf()),
      stream: () => {
        const obj: { on: (event: string, cb: (m: unknown) => void) => unknown } = {
          on(event, cb) {
            if (event === "finalMessage") setTimeout(() => cb(finalOf()), 0);
            return obj;
          },
        };
        return obj;
      },
    };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let AnthropicProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMService: (typeof import("../src/index.js"))["LLMService"];
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMOutputBudgetExhaustedError: (typeof import("../src/index.js"))["LLMOutputBudgetExhaustedError"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  AnthropicProviderLive = mod.AnthropicProviderLive;
  LLMService = mod.LLMService;
  LLMConfig = mod.LLMConfig;
  LLMOutputBudgetExhaustedError = mod.LLMOutputBudgetExhaustedError;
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

const completeFlip = (maxTokens?: number) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], maxTokens });
    }).pipe(Effect.provide(makeLayer()), Effect.flip),
  );

const streamFlip = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({ messages: [{ role: "user", content: "hi" }] });
      return yield* Stream.runDrain(stream);
    }).pipe(Effect.provide(makeLayer()), Effect.flip),
  );

const completeOk = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }] });
    }).pipe(Effect.provide(makeLayer())),
  );

describe("LLMOutputBudgetExhaustedError (max_tokens, no content)", () => {
  it("complete(): typed error with stopReason, maxTokens, outputTokens", async () => {
    current = { content: [], stop_reason: "max_tokens", output_tokens: 1024 };
    const error = await completeFlip(1024);
    expect(error).toBeInstanceOf(LLMOutputBudgetExhaustedError);
    const e = error as InstanceType<typeof LLMOutputBudgetExhaustedError>;
    expect(e._tag).toBe("LLMOutputBudgetExhaustedError");
    expect(e.provider).toBe("anthropic");
    expect(e.stopReason).toBe("max_tokens");
    expect(e.maxTokens).toBe(1024);
    expect(e.outputTokens).toBe(1024);
    expect(e.message).toContain("max_tokens");
  }, 15000);

  it("stream(): typed error with the same fields", async () => {
    current = { content: [], stop_reason: "max_tokens", output_tokens: 7 };
    const error = await streamFlip();
    expect(error).toBeInstanceOf(LLMOutputBudgetExhaustedError);
    const e = error as InstanceType<typeof LLMOutputBudgetExhaustedError>;
    expect(e.stopReason).toBe("max_tokens");
    expect(e.outputTokens).toBe(7);
    expect(e.maxTokens).toBeGreaterThan(0);
  }, 15000);

  it("is not retried and not failover-eligible (identical request cannot succeed)", async () => {
    const { isRetryableLLMError, isFallbackEligibleError } = await import("../src/index.js");
    current = { content: [], stop_reason: "max_tokens", output_tokens: 0 };
    const error = await completeFlip();
    expect(isRetryableLLMError(error)).toBe(false);
    expect(isFallbackEligibleError(error)).toBe(false);
  }, 15000);

  it("boundary: one text block with max_tokens passes through (no error)", async () => {
    current = { content: [{ type: "text", text: "partial" }], stop_reason: "max_tokens", output_tokens: 1024 };
    const out = await completeOk();
    expect(out.content).toBe("partial");
    expect(out.stopReason).toBe("max_tokens");
  }, 15000);

  it("boundary: empty text plus tool_use with max_tokens is not an error", async () => {
    current = {
      content: [{ type: "tool_use", id: "t1", name: "web-search", input: { q: "x" } }],
      stop_reason: "max_tokens",
      output_tokens: 1024,
    };
    const out = await completeOk();
    expect(out.toolCalls?.length).toBe(1);
  }, 15000);

  it("refusal with no content stays a generic LLMError", async () => {
    current = { content: [], stop_reason: "refusal", output_tokens: 0 };
    const error = await completeFlip();
    expect((error as { _tag?: string })._tag).toBe("LLMError");
    expect(error).not.toBeInstanceOf(LLMOutputBudgetExhaustedError);
  }, 15000);
});
