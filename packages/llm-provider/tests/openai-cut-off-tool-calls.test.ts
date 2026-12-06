// Run: bun test packages/llm-provider/tests/openai-cut-off-tool-calls.test.ts --timeout 15000
//
// A reply cut off at the output budget must report stopReason max_tokens even
// when it carries tool calls (trace shape from Cortex run 3861uq522ty49:
// finish_reason "length" with one file-write call whose arguments stop
// mid-JSON). Before the fix openai.ts reported tool_use on both paths.
import { describe, it, expect, mock, beforeAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import type { StreamEvent } from "../src/types.js";

const CUT_ARGS = '{"path":"src/app.ts","content":"export const a = 1;\\nexport function b(';
const WHOLE_ARGS = '{"path":"src/app.ts"}';

let finishReason = "length";
let args = CUT_ARGS;

async function* streamChunks() {
  yield {
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: "call_1", function: { name: "file-write", arguments: "" } }],
        },
      },
    ],
  };
  yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] };
  yield { choices: [{ delta: {}, finish_reason: finishReason }] };
}

const mockCreate = mock(async (opts: { stream?: boolean }) => {
  if (opts?.stream) return streamChunks();
  return {
    id: "chatcmpl_test",
    model: "gpt-4o",
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "file-write", arguments: args } },
          ],
        },
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2000, total_tokens: 2010 },
  };
});

mock.module("openai", () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockCreate } };
  },
}));

import type { LLMService as LLMServiceType } from "../src/index.js";
import type { Layer as EffectLayer } from "effect";

let OpenAIProviderLive: EffectLayer.Layer<LLMServiceType>;
let LLMService: (typeof import("../src/index.js"))["LLMService"];
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];

beforeAll(async () => {
  const mod = await import("../src/index.js");
  OpenAIProviderLive = mod.OpenAIProviderLive;
  LLMService = mod.LLMService;
  LLMConfig = mod.LLMConfig;
});

function makeLayer() {
  const configLayer = Layer.succeed(LLMConfig, {
    provider: "openai" as const,
    openaiApiKey: "test-key",
    defaultModel: "gpt-4o",
    defaultMaxTokens: 1024,
    defaultTemperature: 0.5,
    pricingRegistry: undefined,
  });
  return Layer.provide(OpenAIProviderLive, configLayer);
}

const TOOLS = [
  { name: "file-write", description: "write a file", inputSchema: { type: "object", properties: {} } },
];

const runComplete = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
    }).pipe(Effect.provide(makeLayer())),
  );

const runStream = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], tools: TOOLS });
      return Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
    }).pipe(Effect.provide(makeLayer())),
  );

const completeStop = (events: StreamEvent[]) => {
  const done = events.find((e) => e.type === "content_complete");
  return done?.type === "content_complete" ? done.stopReason : undefined;
};

describe("OpenAI: a cut-off reply reports max_tokens even with tool calls", () => {
  it("complete(): length + cut args -> max_tokens, call marked truncated", async () => {
    finishReason = "length";
    args = CUT_ARGS;
    const res = await runComplete();
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.length).toBe(1);
    expect(res.toolCalls?.[0]?.truncated).toBe(true);
  }, 15000);

  it("complete(): length + whole args -> still max_tokens, call not marked", async () => {
    finishReason = "length";
    args = WHOLE_ARGS;
    const res = await runComplete();
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  it("complete(): tool_calls finish stays tool_use", async () => {
    finishReason = "tool_calls";
    args = WHOLE_ARGS;
    const res = await runComplete();
    expect(res.stopReason).toBe("tool_use");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  it("stream(): length + cut args -> content_complete stopReason max_tokens", async () => {
    finishReason = "length";
    args = CUT_ARGS;
    const events = await runStream();
    expect(events.some((e) => e.type === "tool_use_start")).toBe(true);
    expect(completeStop(events)).toBe("max_tokens");
  }, 15000);

  it("stream(): tool_calls finish -> content_complete stopReason tool_use", async () => {
    finishReason = "tool_calls";
    args = WHOLE_ARGS;
    const events = await runStream();
    expect(completeStop(events)).toBe("tool_use");
  }, 15000);
});
