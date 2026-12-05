// Run: bun test packages/llm-provider/tests/openai-prompt-cache-key.test.ts --timeout 15000
//
// LLMConfig.openaiPromptCacheKey is opt-in: set -> top-level `prompt_cache_key`
// on complete(), stream() and completeStructured(); unset -> no such key.

import { describe, it, expect, mock, beforeAll, beforeEach } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";

type CreateBody = Record<string, unknown> & { readonly stream?: boolean };
const sentBodies: CreateBody[] = [];

async function* emptyStream() {
  yield { choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] };
}

const mockCreate = mock(async (body: CreateBody) => {
  sentBodies.push(body);
  if (body.stream) return emptyStream();
  return {
    choices: [
      {
        message: { content: JSON.stringify({ probability: 0.5 }), role: "assistant", tool_calls: undefined },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    model: "gpt-4o",
  };
});

mock.module("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockCreate } };
    embeddings = { create: async () => ({ data: [] }) };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";

let OpenAIProviderLive: Layer.Layer<LLMServiceType>;
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMService: (typeof import("../src/index.js"))["LLMService"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  OpenAIProviderLive = mod.OpenAIProviderLive as Layer.Layer<LLMServiceType>;
  LLMConfig = mod.LLMConfig;
  LLMService = mod.LLMService;
});

beforeEach(() => {
  sentBodies.length = 0;
});

const run = <A>(eff: Effect.Effect<A, unknown, LLMServiceType>, key?: string) =>
  Effect.runPromise(
    eff.pipe(
      Effect.provide(
        OpenAIProviderLive.pipe(
          Layer.provide(
            Layer.succeed(
              LLMConfig,
              LLMConfig.of({
                defaultProvider: "openai",
                defaultModel: "gpt-4o",
                openaiApiKey: "test-key",
                defaultMaxTokens: 1024,
                defaultTemperature: 0.7,
                supportsPromptCaching: false,
                maxRetries: 1,
                timeoutMs: 30_000,
                embeddingConfig: { model: "text-embedding-3-small", dimensions: 3, provider: "openai", batchSize: 100 },
                ...(key !== undefined ? { openaiPromptCacheKey: key } : {}),
              }),
            ),
          ),
        ) as Layer.Layer<LLMServiceType, unknown>,
      ),
    ),
  );

const messages = [{ role: "user" as const, content: "Say hi" }];
const ProbabilitySchema = Schema.Struct({ probability: Schema.Number });

const sites = [
  ["complete()", (key?: string) => run(Effect.flatMap(LLMService, (l) => l.complete({ messages })), key)],
  [
    "stream()",
    (key?: string) =>
      run(Effect.flatMap(LLMService, (l) => Effect.flatMap(l.stream({ messages }), (s) => Stream.runCollect(s))), key),
  ],
  [
    "completeStructured()",
    (key?: string) =>
      run(Effect.flatMap(LLMService, (l) => l.completeStructured({ messages, outputSchema: ProbabilitySchema })), key),
  ],
] as const;

describe("OpenAI provider — openaiPromptCacheKey", () => {
  for (const [name, call] of sites) {
    it(`${name} sends prompt_cache_key when configured`, async () => {
      await call("agent-run-1");
      expect(sentBodies[sentBodies.length - 1]?.prompt_cache_key).toBe("agent-run-1");
    });

    it(`${name} default body has no prompt_cache_key`, async () => {
      await call();
      expect(sentBodies.length).toBeGreaterThan(0);
      expect(sentBodies[sentBodies.length - 1]).not.toHaveProperty("prompt_cache_key");
    });
  }
});
