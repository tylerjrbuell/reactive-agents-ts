// Run: bun test packages/llm-provider/tests/openai-seed-wiring.test.ts --timeout 15000
//
// CompletionRequest.seed (src/request-seed.ts) reaches the OpenAI chat
// completions body as top-level `seed` on complete(), stream() and
// completeStructured(). Without a seed the body has no `seed` key, so the wire
// is unchanged for every existing caller.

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

const run = <A>(eff: Effect.Effect<A, unknown, LLMServiceType>) =>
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
                embeddingConfig: {
                  model: "text-embedding-3-small",
                  dimensions: 3,
                  provider: "openai",
                  batchSize: 100,
                },
              }),
            ),
          ),
        ) as Layer.Layer<LLMServiceType, unknown>,
      ),
    ),
  );

const messages = [{ role: "user" as const, content: "Say hi" }];
const ProbabilitySchema = Schema.Struct({ probability: Schema.Number });
const withSeed = (seed?: number) => (seed !== undefined ? { seed } : {});

const viaComplete = (seed?: number) =>
  run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages, ...withSeed(seed) })));

const viaStream = (seed?: number) =>
  run(
    Effect.flatMap(LLMService, (llm) =>
      Effect.flatMap(llm.stream({ messages, ...withSeed(seed) }), (s) => Stream.runCollect(s)),
    ),
  );

const viaStructured = (seed?: number) =>
  run(
    Effect.flatMap(LLMService, (llm) =>
      llm.completeStructured({ messages, outputSchema: ProbabilitySchema, ...withSeed(seed) }),
    ),
  );

const lastBody = () => sentBodies[sentBodies.length - 1];

describe("OpenAI provider — CompletionRequest.seed wiring", () => {
  const sites = [
    ["complete()", viaComplete],
    ["stream()", viaStream],
    ["completeStructured()", viaStructured],
  ] as const;

  for (const [name, call] of sites) {
    it(`${name} sends top-level seed when the request sets a seed`, async () => {
      await call(7);
      expect(sentBodies.length).toBeGreaterThan(0);
      expect(lastBody()?.seed).toBe(7);
    });

    it(`${name} sends no seed key when the request omits it`, async () => {
      await call();
      expect(sentBodies.length).toBeGreaterThan(0);
      expect(lastBody()).not.toHaveProperty("seed");
    });
  }
});
