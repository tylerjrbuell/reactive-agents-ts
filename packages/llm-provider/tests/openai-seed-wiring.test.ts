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

// LLMConfig.defaultSeed: the run-level seed for callers (benchmarks, kernel
// runs) that do not build each CompletionRequest themselves.
const run = <A>(eff: Effect.Effect<A, unknown, LLMServiceType>, defaultSeed?: number) =>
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
                ...(defaultSeed !== undefined ? { defaultSeed } : {}),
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

const viaComplete = (seed?: number, defaultSeed?: number) =>
  run(Effect.flatMap(LLMService, (llm) => llm.complete({ messages, ...withSeed(seed) })), defaultSeed);

const viaStream = (seed?: number, defaultSeed?: number) =>
  run(
    Effect.flatMap(LLMService, (llm) =>
      Effect.flatMap(llm.stream({ messages, ...withSeed(seed) }), (s) => Stream.runCollect(s)),
    ),
    defaultSeed,
  );

const viaStructured = (seed?: number, defaultSeed?: number) =>
  run(
    Effect.flatMap(LLMService, (llm) =>
      llm.completeStructured({ messages, outputSchema: ProbabilitySchema, ...withSeed(seed) }),
    ),
    defaultSeed,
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

    it(`${name} sends LLMConfig.defaultSeed when the request has no seed`, async () => {
      await call(undefined, 1234);
      expect(sentBodies.length).toBeGreaterThan(0);
      expect(lastBody()?.seed).toBe(1234);
    });

    it(`${name} lets the request seed override LLMConfig.defaultSeed`, async () => {
      await call(7, 1234);
      expect(lastBody()?.seed).toBe(7);
    });
  }
});

describe("LLMConfig.defaultSeed — how a caller sets it", () => {
  it("createLLMProviderLayer modelParams.seed reaches the wire", async () => {
    const mod = await import("../src/index.js");
    const layer = mod.createLLMProviderLayer("openai", undefined, "gpt-4o", { seed: 99, apiKey: "test-key" }, false);
    await Effect.runPromise(
      Effect.flatMap(LLMService, (llm) => llm.complete({ messages })).pipe(
        Effect.provide(layer as Layer.Layer<LLMServiceType, unknown>),
      ),
    );
    expect(lastBody()?.seed).toBe(99);
  });

  it("readLLMConfigFromEnv reads LLM_DEFAULT_SEED, and ignores a non-integer value", async () => {
    const mod = await import("../src/index.js");
    const prior = process.env.LLM_DEFAULT_SEED;
    try {
      process.env.LLM_DEFAULT_SEED = "314";
      expect(mod.readLLMConfigFromEnv().defaultSeed).toBe(314);
      process.env.LLM_DEFAULT_SEED = "not-a-seed";
      expect(mod.readLLMConfigFromEnv()).not.toHaveProperty("defaultSeed");
      delete process.env.LLM_DEFAULT_SEED;
      expect(mod.readLLMConfigFromEnv()).not.toHaveProperty("defaultSeed");
    } finally {
      if (prior === undefined) delete process.env.LLM_DEFAULT_SEED;
      else process.env.LLM_DEFAULT_SEED = prior;
    }
  });
});
