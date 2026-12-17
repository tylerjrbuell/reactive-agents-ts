// Run: bun run repo test packages/llm-provider/tests/provider-model-params-cache-system-prompt.test.ts
//
// GH #378: `ProviderModelParams.cacheSystemPrompt` must reach `LLMConfig`
// through `createLLMProviderLayer` (and the fallback chain's defaults), so a
// builder wither is not write-only. Observed on the Anthropic wire: the system
// prompt becomes a cache_control text block only when the flag arrives.
import { describe, it, expect, mock, afterAll } from "bun:test";
import { Effect } from "effect";

const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

let captured: Record<string, unknown> | null = null;

const mockCreate = mock(async (opts: unknown) => {
  captured = opts as Record<string, unknown>;
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    model: "claude-sonnet-4-6",
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  };
});

mock.module("@anthropic-ai/sdk", () => ({
  default: class MockAnthropic {
    messages = { create: mockCreate };
  },
}));

const { LLMService } = await import("../src/index.js");
const { createLLMProviderLayer } = await import("../src/runtime.js");
const { withProviderFallback } = await import("../src/fallback-chain.js");

const CC = { type: "ephemeral" } as const;
const MARKED = [{ type: "text", text: "be brief", cache_control: CC }];

const systemSent = <R, E>(layer: import("effect").Layer.Layer<typeof LLMService.Service, E, R>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      captured = null;
      const llm = yield* LLMService;
      yield* llm.complete({ messages: [{ role: "user", content: "hi" }], systemPrompt: "be brief" });
      return captured!.system;
    }).pipe(Effect.provide(layer as never)) as Effect.Effect<unknown>,
  );

const viaLayer = (params: Record<string, unknown>) =>
  createLLMProviderLayer("anthropic", undefined, "claude-sonnet-4-6", { apiKey: "test-key", ...params });

describe("ProviderModelParams.cacheSystemPrompt (GH #378)", () => {
  it("true reaches LLMConfig: system prompt carries the breakpoint", async () => {
    expect(await systemSent(viaLayer({ cacheSystemPrompt: true }))).toEqual(MARKED);
  });

  it("explicit false is carried (not dropped): system stays a plain string", async () => {
    expect(await systemSent(viaLayer({ cacheSystemPrompt: false }))).toBe("be brief");
  });

  it("not passed: undefined/off, wire unchanged", async () => {
    expect(await systemSent(viaLayer({}))).toBe("be brief");
  });

  it("fallback chain defaults carry the flag into each target", async () => {
    const layer = withProviderFallback(
      [{ provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test-key" }],
      { defaults: { cacheSystemPrompt: true } },
    );
    expect(await systemSent(layer)).toEqual(MARKED);
  });

  it("fallback chain without the default leaves it off", async () => {
    const layer = withProviderFallback([
      { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test-key" },
    ]);
    expect(await systemSent(layer)).toBe("be brief");
  });
});
