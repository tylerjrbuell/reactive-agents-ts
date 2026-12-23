// Run: bun test packages/llm-provider/tests/ollama-user-pricing.test.ts --timeout 15000
//
// Issue #530: user pricing (pricingRegistry / .withModelPricing()) must apply
// to Ollama/local provider calls across complete(), stream(), and
// completeStructured() with priceSource "user", while preserving the $0
// price-book default when no user pricing is configured for the model.

import { describe, it, expect, mock, afterAll } from "bun:test";
import { Effect, FiberRef, Layer, Option, Schema, Stream } from "effect";

// Bun module mocks are process-global and leak across test files. Capture the
// real module and re-install it in afterAll so later files hit the real SDK.
const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

const INPUT_TOKENS = 1_000;
const OUTPUT_TOKENS = 500;
const USER_RATES = { input: 5, output: 20 } as const;
const EXPECTED_USD = (INPUT_TOKENS * USER_RATES.input + OUTPUT_TOKENS * USER_RATES.output) / 1_000_000;

const finalMessage = () => ({
  model: "qwen3.5:2b",
  message: { role: "assistant", content: JSON.stringify({ answer: "ok" }), tool_calls: undefined },
  done: true,
  done_reason: "stop",
  prompt_eval_count: INPUT_TOKENS,
  eval_count: OUTPUT_TOKENS,
});

const makeMockStream = () => ({
  abort: () => {},
  [Symbol.asyncIterator]: async function* () {
    yield { message: { role: "assistant", content: "ok" }, done: false };
    yield { ...finalMessage(), message: { role: "assistant", content: "" } };
  },
});

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string }) {}
    chat = async (opts: { readonly stream?: boolean }) =>
      opts.stream ? makeMockStream() : finalMessage();
    embed = async () => ({ embeddings: [[0.1]] });
    show = async () => ({ template: "default", capabilities: [] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import { StructuredUsageRef } from "../src/structured-parse-retry.js";
import { priceFor } from "../src/price-book/price-book.js";
import type { PricingRegistry } from "../src/price-book/schema.js";
import { ollamaUsage } from "../src/providers/ollama-call-facts.js";
import { ollamaStructuredAttempt } from "../src/providers/ollama-structured-attempt.js";
import { makeLLMConfig } from "./helpers/llm-config.js";

const makeLayer = (pricingRegistry?: PricingRegistry) =>
  LocalProviderLive.pipe(
    Layer.provide(
      Layer.succeed(
        LLMConfig,
        makeLLMConfig({
          defaultProvider: "ollama",
          defaultModel: "qwen3.5:2b",
          ollamaEndpoint: "http://localhost:11434",
          ...(pricingRegistry !== undefined ? { pricingRegistry } : {}),
        }),
      ),
    ),
  );

const messages = [{ role: "user" as const, content: "Say ok" }];
const AnswerSchema = Schema.Struct({ answer: Schema.String });

describe("Issue #530 — Ollama user pricing", () => {
  it("ollamaUsage applies user pricing when configured and falls back to $0 price-book otherwise", () => {
    const priced = ollamaUsage(
      { prompt_eval_count: INPUT_TOKENS, eval_count: OUTPUT_TOKENS },
      "qwen3.5:2b",
      { "qwen3.5:2b": USER_RATES },
    );
    expect(priced.estimatedCost).toBeCloseTo(EXPECTED_USD, 12);
    expect(priced.priceSource).toBe("user");

    const unconfiguredModel = ollamaUsage(
      { prompt_eval_count: INPUT_TOKENS, eval_count: OUTPUT_TOKENS },
      "qwen3.5:2b",
      { "other:7b": USER_RATES },
    );
    expect(unconfiguredModel.estimatedCost).toBe(0);
    expect(unconfiguredModel.priceSource).toBe("price-book");

    const noRegistry = ollamaUsage({ prompt_eval_count: INPUT_TOKENS, eval_count: OUTPUT_TOKENS });
    expect(noRegistry.estimatedCost).toBe(0);
    expect(noRegistry.priceSource).toBe("price-book");
  });

  it("ollamaStructuredAttempt applies user pricing when configured", () => {
    const attempt = ollamaStructuredAttempt(
      {
        message: { content: '{"answer":"ok"}' },
        prompt_eval_count: INPUT_TOKENS,
        eval_count: OUTPUT_TOKENS,
        done_reason: "stop",
      },
      undefined,
      "qwen3.5:2b",
      { "qwen3.5:2b": USER_RATES },
    );
    expect(attempt.usage.estimatedCost).toBeCloseTo(EXPECTED_USD, 12);
    expect(attempt.usage.priceSource).toBe("user");
  });

  it("priceFor strips ollama/ prefix when matching user pricingRegistry", () => {
    const entry = priceFor("ollama", "ollama/qwen3.5:2b", { "qwen3.5:2b": USER_RATES });
    expect(Option.isSome(entry)).toBe(true);
    if (Option.isSome(entry)) {
      expect(entry.value.source).toBe("user");
      expect(entry.value.input).toBe(USER_RATES.input);
      expect(entry.value.output).toBe(USER_RATES.output);
    }
  });

  it("LocalProviderLive complete(), stream(), and completeStructured() book user pricing", async () => {
    const layer = makeLayer({ "qwen3.5:2b": USER_RATES });

    const completed = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages });
      }).pipe(Effect.provide(layer)),
    );
    expect(completed.usage.estimatedCost).toBeCloseTo(EXPECTED_USD, 12);
    expect(completed.usage.priceSource).toBe("user");

    const streamEvents = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages });
        return Array.from(yield* Stream.runCollect(stream));
      }).pipe(Effect.provide(layer)),
    );
    const usageEv = streamEvents.find((e) => e.type === "usage");
    expect(usageEv?.type).toBe("usage");
    if (usageEv?.type === "usage") {
      expect(usageEv.usage.estimatedCost).toBeCloseTo(EXPECTED_USD, 12);
      expect(usageEv.usage.priceSource).toBe("user");
    }

    const structuredUsage = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        yield* FiberRef.set(StructuredUsageRef, null);
        yield* llm.completeStructured({ messages, outputSchema: AnswerSchema });
        return yield* FiberRef.get(StructuredUsageRef);
      }).pipe(Effect.provide(layer)),
    );
    expect(structuredUsage?.estimatedCost).toBeCloseTo(EXPECTED_USD, 12);
    expect(structuredUsage?.priceSource).toBe("user");
  });

  it("LocalProviderLive preserves $0 price-book default when no user pricing is configured", async () => {
    const layer = makeLayer();

    const completed = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages });
      }).pipe(Effect.provide(layer)),
    );
    expect(completed.usage.estimatedCost).toBe(0);
    expect(completed.usage.priceSource).toBe("price-book");

    const streamEvents = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages });
        return Array.from(yield* Stream.runCollect(stream));
      }).pipe(Effect.provide(layer)),
    );
    const usageEv = streamEvents.find((e) => e.type === "usage");
    expect(usageEv?.type).toBe("usage");
    if (usageEv?.type === "usage") {
      expect(usageEv.usage.estimatedCost).toBe(0);
      expect(usageEv.usage.priceSource).toBe("price-book");
    }
  });
});
