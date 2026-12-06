// Run: bun test packages/llm-provider/tests/anthropic-cut-off-tool-calls.test.ts --timeout 15000
//
// A reply cut off at the output budget (stop_reason "max_tokens") must report
// stopReason max_tokens on BOTH paths even when it carries a tool_use block,
// and the cut call must be marked truncated. Before the fix complete() already
// said max_tokens but did not mark the call, and stream() sent no stop reason
// at all, so the kernel kept the "tool_use" it set on tool_use_start.
import { describe, it, expect, mock, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import type { StreamEvent } from "../src/types.js";

const realAnthropicSdk = { ...(await import("@anthropic-ai/sdk")) };
afterAll(() => {
  mock.module("@anthropic-ai/sdk", () => realAnthropicSdk);
});

let stopReason = "max_tokens";

const finalMessage = () => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  content: [{ type: "tool_use", id: "toolu_1", name: "file-write", input: {} }],
  model: "claude-sonnet-4-6",
  stop_reason: stopReason,
  usage: { input_tokens: 10, output_tokens: 2000 },
});

const makeMockStream = () => {
  const obj: { on: (event: string, cb: (m: unknown) => void) => unknown } = {
    on(event, cb) {
      if (event === "streamEvent") {
        setTimeout(() => {
          cb({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "file-write" },
          });
          cb({
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"path":"a.ts","content":"exp' },
          });
        }, 0);
      }
      if (event === "finalMessage") setTimeout(() => cb(finalMessage()), 5);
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

function makeLayer() {
  const configLayer = Layer.succeed(LLMConfig, {
    provider: "anthropic" as const,
    apiKey: "test-key",
    defaultModel: "claude-sonnet-4-6",
    defaultMaxTokens: 1024,
    defaultTemperature: 0.5,
    pricingRegistry: undefined,
  });
  return Layer.provide(AnthropicProviderLive, configLayer);
}

const TOOLS = [
  { name: "file-write", description: "write a file", inputSchema: { type: "object", properties: {} } },
];

describe("Anthropic: a cut-off reply reports max_tokens even with tool calls", () => {
  it("complete(): max_tokens + tool_use block -> max_tokens, call marked truncated", async () => {
    stopReason = "max_tokens";
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
      }).pipe(Effect.provide(makeLayer())),
    );
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBe(true);
  }, 15000);

  it("complete(): tool_use stop stays tool_use, call not marked", async () => {
    stopReason = "tool_use";
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
      }).pipe(Effect.provide(makeLayer())),
    );
    expect(res.stopReason).toBe("tool_use");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  for (const [raw, expected] of [
    ["max_tokens", "max_tokens"],
    ["tool_use", "tool_use"],
  ] as const) {
    it(`stream(): stop_reason ${raw} -> content_complete stopReason ${expected}`, async () => {
      stopReason = raw;
      const events = await Effect.runPromise(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
          return Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
        }).pipe(Effect.provide(makeLayer())),
      );
      const done = events.find((e) => e.type === "content_complete");
      expect(done?.type === "content_complete" ? done.stopReason : undefined).toBe(expected);
    }, 15000);
  }
});
