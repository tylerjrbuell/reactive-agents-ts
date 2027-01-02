// Run: bun test packages/llm-provider/tests/openai-prompt-cache-key.test.ts --timeout 15000
//
// OpenAI `prompt_cache_key` routing:
//   - providerName === "openai" + unset -> auto-derived "ra_" + sha256(...).slice(0, 32)
//   - providerName === "openai" + non-empty string -> explicit override verbatim
//   - providerName === "openai" + "" -> opt-out (field omitted)
//   - non-"openai" OpenAI-compat providers (Groq, xAI) -> never sent

import { describe, it, expect, mock, beforeAll, beforeEach } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";
import { deriveOpenAIPromptCacheKey } from "../src/providers/openai-prompt-cache-key.js";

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

import type { LLMService as LLMServiceType, ToolDefinition } from "../src/index.js";

let OpenAIProviderLive: Layer.Layer<LLMServiceType>;
let GroqProviderLive: Layer.Layer<LLMServiceType>;
let XAIProviderLive: Layer.Layer<LLMServiceType>;
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMService: (typeof import("../src/index.js"))["LLMService"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  OpenAIProviderLive = mod.OpenAIProviderLive as Layer.Layer<LLMServiceType>;
  GroqProviderLive = mod.GroqProviderLive as Layer.Layer<LLMServiceType>;
  XAIProviderLive = mod.XAIProviderLive as Layer.Layer<LLMServiceType>;
  LLMConfig = mod.LLMConfig;
  LLMService = mod.LLMService;
});

beforeEach(() => {
  sentBodies.length = 0;
});

const run = <A>(
  eff: Effect.Effect<A, unknown, LLMServiceType>,
  key?: string,
  providerLayer?: Layer.Layer<LLMServiceType>,
) =>
  Effect.runPromise(
    eff.pipe(
      Effect.provide(
        (providerLayer ?? OpenAIProviderLive).pipe(
          Layer.provide(
            Layer.succeed(
              LLMConfig,
              LLMConfig.of({
                defaultProvider: "openai",
                defaultModel: "gpt-4o",
                openaiApiKey: "test-key",
                groqApiKey: "test-groq-key",
                xaiApiKey: "test-xai-key",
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
const TOOLS_A: readonly ToolDefinition[] = [
  { name: "file-read", description: "read", inputSchema: { type: "object", properties: {} } },
  { name: "web-search", description: "search", inputSchema: { type: "object", properties: {} } },
];
const TOOLS_B: readonly ToolDefinition[] = [
  { name: "file-write", description: "write", inputSchema: { type: "object", properties: {} } },
];

const sites = [
  ["complete()", (key?: string) => run(Effect.flatMap(LLMService, (l) => l.complete({ messages, systemPrompt: "sys", tools: TOOLS_A })), key)],
  [
    "stream()",
    (key?: string) =>
      run(Effect.flatMap(LLMService, (l) => Effect.flatMap(l.stream({ messages, systemPrompt: "sys", tools: TOOLS_A }), (s) => Stream.runCollect(s))), key),
  ],
  [
    "completeStructured()",
    (key?: string) =>
      run(Effect.flatMap(LLMService, (l) => l.completeStructured({ messages, systemPrompt: "sys", outputSchema: ProbabilitySchema })), key),
  ],
] as const;

describe("OpenAI provider — openaiPromptCacheKey", () => {
  for (const [name, call] of sites) {
    it(`${name} sends explicit prompt_cache_key verbatim when configured`, async () => {
      await call("agent-run-1");
      expect(sentBodies[sentBodies.length - 1]?.prompt_cache_key).toBe("agent-run-1");
    });

    it(`${name} auto-derives a stable prompt_cache_key when unset`, async () => {
      await call();
      const key = sentBodies[sentBodies.length - 1]?.prompt_cache_key;
      expect(typeof key).toBe("string");
      expect(key).toMatch(/^ra_[0-9a-f]{32}$/);
      const expected = deriveOpenAIPromptCacheKey(
        "gpt-4o",
        "sys",
        name === "completeStructured()" ? undefined : TOOLS_A,
      );
      expect(key).toBe(expected);
    });

    it(`${name} omits prompt_cache_key when opted out with empty string ""`, async () => {
      await call("");
      expect(sentBodies.length).toBeGreaterThan(0);
      expect(sentBodies[sentBodies.length - 1]).not.toHaveProperty("prompt_cache_key");
    });
  }

  it("auto-derived key is stable across multi-turn requests and changes when model, systemPrompt, or tools differ", async () => {
    await run(
      Effect.gen(function* () {
        const l = yield* LLMService;
        yield* l.complete({ messages: [{ role: "user", content: "turn 1" }], systemPrompt: "sys-1", tools: TOOLS_A });
        yield* l.complete({
          messages: [
            { role: "user", content: "turn 1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "turn 2" },
          ],
          systemPrompt: "sys-1",
          tools: TOOLS_A,
        });
        yield* l.complete({ messages, systemPrompt: "sys-2", tools: TOOLS_A });
        yield* l.complete({ messages, systemPrompt: "sys-1", tools: TOOLS_B });
        yield* l.complete({ model: "gpt-4o-mini", messages, systemPrompt: "sys-1", tools: TOOLS_A });
      }),
    );

    expect(sentBodies).toHaveLength(5);
    const [k1, k2, kDiffSys, kDiffTools, kDiffModel] = sentBodies.map((b) => b.prompt_cache_key);
    expect(k1).toBe(k2);
    expect(kDiffSys).not.toBe(k1);
    expect(kDiffTools).not.toBe(k1);
    expect(kDiffModel).not.toBe(k1);
  });

  it("non-openai OpenAI-compatible providers (Groq, xAI) never receive prompt_cache_key", async () => {
    for (const provider of [GroqProviderLive, XAIProviderLive]) {
      for (const key of [undefined, "explicit-key", ""]) {
        sentBodies.length = 0;
        await run(
          Effect.flatMap(LLMService, (l) => l.complete({ messages, systemPrompt: "sys", tools: TOOLS_A })),
          key,
          provider,
        );
        expect(sentBodies.length).toBeGreaterThan(0);
        expect(sentBodies[sentBodies.length - 1]).not.toHaveProperty("prompt_cache_key");
      }
    }
  });
});
