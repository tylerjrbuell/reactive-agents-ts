// Run: bun test packages/llm-provider/tests/local-cache-reset-seam.test.ts --timeout 15000
//
// Seam pin for `_resetLocalProviderCachesForTesting`. A full-repo `bun test`
// shares module-global capability caches across files; an earlier file that
// cached qwen3:4b as non-thinking made the Ollama thinking tests see `think`
// dropped. This pin seeds that pollution, shows it bites, then shows the seam
// clears it.

import { describe, it, expect, mock, afterAll, beforeEach } from "bun:test";
import { Effect, Layer } from "effect";

const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

const chatCalls: Array<Record<string, unknown>> = [];
let showCapabilities: string[] = [];

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string; fetch?: typeof fetch }) {}
    chat = async (opts: Record<string, unknown>) => {
      chatCalls.push(opts);
      return {
        done: true,
        done_reason: "stop",
        message: { role: "assistant", content: "ok" },
        prompt_eval_count: 1,
        eval_count: 1,
      };
    };
    show = async (_opts: { model: string }) => ({ capabilities: showCapabilities });
    embed = async (_opts: unknown) => ({ embeddings: [[0.1]] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
const { resolveThinking, inlineProbeCache, _resetLocalProviderCachesForTesting } = await import(
  "../src/providers/ollama-thinking.js"
);
import { resolveCapability, registerProbedCapability } from "../src/capability-resolver.js";
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import { makeLLMConfig } from "./helpers/llm-config.js";

const ENDPOINT = "http://localhost:11434";
const showNone = { show: async (_o: { model: string }) => ({ capabilities: [] as string[] }) };

const runThinkTrue = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], model: "qwen3:4b" });
    }).pipe(
      Effect.provide(
        LocalProviderLive.pipe(
          Layer.provide(
            Layer.succeed(
              LLMConfig,
              makeLLMConfig({
                defaultProvider: "ollama",
                defaultModel: "qwen3:4b",
                ollamaEndpoint: ENDPOINT,
                thinking: true,
              }),
            ),
          ),
        ),
      ),
    ),
  );

/** Seed the pollution: a fallback capability for qwen3:4b plus a cached `false` thinking probe. */
const pollute = async () => {
  const fallback = resolveCapability("ollama", "no-such-model-for-fallback");
  expect(fallback.source).toBe("fallback");
  inlineProbeCache.set(`${ENDPOINT}::qwen3:4b`, { ...fallback, model: "qwen3:4b" });
  // Fallback capability does not short-circuit, so the show probe runs and caches false.
  await resolveThinking(showNone, "qwen3:4b", true, fallback);
};

describe("_resetLocalProviderCachesForTesting", () => {
  beforeEach(() => {
    _resetLocalProviderCachesForTesting();
    chatCalls.length = 0;
    showCapabilities = [];
  });

  it("polluted caches drop think:true for qwen3:4b (the order-dependent failure)", async () => {
    await pollute();
    await runThinkTrue();
    expect(chatCalls[0]?.think).toBeUndefined();
  }, 15000);

  it("a probed-registry row without thinking beats the static table, until the reset", async () => {
    const staticRow = resolveCapability("ollama", "qwen3:4b");
    expect(staticRow.supportsThinkingMode).toBe(true);
    registerProbedCapability({ ...staticRow, source: "probe", supportsThinkingMode: false });
    expect(resolveCapability("ollama", "qwen3:4b").supportsThinkingMode).toBe(false);
    _resetLocalProviderCachesForTesting();
    expect(resolveCapability("ollama", "qwen3:4b").supportsThinkingMode).toBe(true);
  });

  it("after the reset, think:true resolves for qwen3:4b again", async () => {
    await pollute();
    _resetLocalProviderCachesForTesting();
    await runThinkTrue();
    expect(chatCalls[0]?.think).toBe(true);
  }, 15000);
});
