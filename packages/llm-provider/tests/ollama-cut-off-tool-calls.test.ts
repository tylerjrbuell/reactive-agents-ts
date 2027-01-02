// Run: bun test packages/llm-provider/tests/ollama-cut-off-tool-calls.test.ts --timeout 15000
//
// A reply cut off at the output budget (done_reason "length") must report
// stopReason max_tokens on both paths even when it carries tool_calls, and
// the last call must be marked truncated. Before the fix local.ts said
// tool_use whenever tool calls were present.
import { describe, it, expect, mock, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";

const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

let doneReason = "length";
let mockThinking: string | undefined = undefined;
let mockToolCalls: Array<{ function: { name: string; arguments: Record<string, unknown> } }> | undefined = [
  { function: { name: "file-write", arguments: { path: "a.ts" } } },
];
let emitDoneFlag = true;
const seenChatOpts: Array<Record<string, unknown>> = [];

const completeResponse = () => ({
  model: "llama3.2",
  message: {
    role: "assistant",
    content: "",
    ...(mockThinking !== undefined ? { thinking: mockThinking } : {}),
    tool_calls: mockToolCalls,
  },
  done: emitDoneFlag,
  done_reason: doneReason,
  prompt_eval_count: 10,
  eval_count: 2000,
});

const makeMockStream = () => {
  const stream: AsyncIterable<Record<string, unknown>> & { abort: () => void } = {
    abort: () => {},
    [Symbol.asyncIterator]: async function* () {
      yield completeResponse();
    },
  };
  return stream;
};

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string; fetch?: typeof fetch }) {}
    chat = async (opts: Record<string, unknown>) => {
      seenChatOpts.push(opts);
      return opts.stream === true ? makeMockStream() : completeResponse();
    };
    show = async (_opts: { model: string }) => ({ capabilities: ["tools", "thinking"] });
    embed = async (_opts: unknown) => ({ embeddings: [[0.1]] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import type { StreamEvent } from "../src/types.js";
import { makeLLMConfig } from "./helpers/llm-config.js";

const configLayer = Layer.succeed(
  LLMConfig,
  makeLLMConfig({
    defaultProvider: "ollama",
    defaultModel: "llama3.2",
    ollamaEndpoint: "http://localhost:11434",
  }),
);

const providerLayer = LocalProviderLive.pipe(Layer.provide(configLayer));

const TOOLS = [
  { name: "file-write", description: "write a file", inputSchema: { type: "object", properties: {} } },
];

const runComplete = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages: [{ role: "user", content: "hi" }], model: "llama3.2", tools: TOOLS });
    }).pipe(Effect.provide(providerLayer)),
  );

const runStreamStop = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: "llama3.2", tools: TOOLS });
      const events = Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
      const done = events.find((e) => e.type === "content_complete");
      return done?.type === "content_complete" ? done.stopReason : undefined;
    }).pipe(Effect.provide(providerLayer)),
  );

describe("Ollama: a cut-off reply reports max_tokens even with tool calls", () => {
  it("complete(): length + tool_calls -> max_tokens, call marked truncated", async () => {
    doneReason = "length";
    emitDoneFlag = true;
    mockToolCalls = [{ function: { name: "file-write", arguments: { path: "a.ts" } } }];
    const res = await runComplete();
    expect(res.toolCalls?.length).toBe(1);
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBe(true);
  }, 15000);

  it("complete(): stop + tool_calls stays tool_use, call not marked", async () => {
    doneReason = "stop";
    emitDoneFlag = true;
    mockToolCalls = [{ function: { name: "file-write", arguments: { path: "a.ts" } } }];
    const res = await runComplete();
    expect(res.stopReason).toBe("tool_use");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  it("stream(): length + tool_calls -> content_complete stopReason max_tokens", async () => {
    doneReason = "length";
    emitDoneFlag = true;
    mockToolCalls = [{ function: { name: "file-write", arguments: { path: "a.ts" } } }];
    expect(await runStreamStop()).toBe("max_tokens");
  }, 15000);

  it("stream(): stop + tool_calls -> content_complete stopReason tool_use", async () => {
    doneReason = "stop";
    emitDoneFlag = true;
    mockToolCalls = [{ function: { name: "file-write", arguments: { path: "a.ts" } } }];
    expect(await runStreamStop()).toBe("tool_use");
  }, 15000);

  it("complete(): think:false + tools + done_reason=length with empty content & empty tool_calls -> stopReason max_tokens", async () => {
    doneReason = "length";
    emitDoneFlag = true;
    mockToolCalls = [];
    seenChatOpts.length = 0;
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "hi" }],
          model: "qwen3:4b",
          tools: TOOLS,
          thinking: false,
        });
      }).pipe(Effect.provide(providerLayer)),
    );
    expect(seenChatOpts.at(-1)?.think).toBe(false);
    expect(Array.isArray(seenChatOpts.at(-1)?.tools)).toBe(true);
    expect(res.content).toBe("");
    expect(res.toolCalls).toBeUndefined();
    expect(res.stopReason).toBe("max_tokens");
  }, 15000);

  it("stream(): think:false + tools + done_reason=length with empty content & empty tool_calls -> stopReason max_tokens (even without done:true)", async () => {
    doneReason = "length";
    mockToolCalls = [];
    for (const doneFlag of [true, false]) {
      emitDoneFlag = doneFlag;
      seenChatOpts.length = 0;
      const events = await Effect.runPromise(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          const s = yield* llm.stream({
            messages: [{ role: "user", content: "hi" }],
            model: "qwen3:4b",
            tools: TOOLS,
            thinking: false,
          });
          return Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
        }).pipe(Effect.provide(providerLayer)),
      );
      expect(seenChatOpts.at(-1)?.think).toBe(false);
      expect(Array.isArray(seenChatOpts.at(-1)?.tools)).toBe(true);
      const done = events.find((e) => e.type === "content_complete");
      expect(done?.type).toBe("content_complete");
      if (done?.type === "content_complete") {
        expect(done.content).toBe("");
        expect(done.stopReason).toBe("max_tokens");
      }
      expect(events.some((e) => e.type === "tool_use_start")).toBe(false);
    }
    emitDoneFlag = true;
  }, 15000);

  it("complete() & stream(): num_predict exhausted inside <think> (done_reason=length, empty content & tool_calls) -> stopReason max_tokens without hanging", async () => {
    doneReason = "length";
    emitDoneFlag = true;
    mockToolCalls = [];
    mockThinking = "Step 1: analyzing the problem deeply until output cap...";

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages: [{ role: "user", content: "hi" }],
          model: "qwen3:4b",
          tools: TOOLS,
          thinking: true,
        });
      }).pipe(Effect.provide(providerLayer)),
    );
    expect(res.content).toBe("");
    expect(res.toolCalls).toBeUndefined();
    expect(res.thinking).toBe(mockThinking);
    expect(res.stopReason).toBe("max_tokens");
    expect(res.stopReason).not.toBe("end_turn");

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const s = yield* llm.stream({
          messages: [{ role: "user", content: "hi" }],
          model: "qwen3:4b",
          tools: TOOLS,
          thinking: true,
        });
        return Array.from(yield* Stream.runCollect(s)) as StreamEvent[];
      }).pipe(Effect.provide(providerLayer)),
    );
    const done = events.find((e) => e.type === "content_complete");
    expect(done?.type).toBe("content_complete");
    if (done?.type === "content_complete") {
      expect(done.content).toBe("");
      expect(done.thinking).toBe(mockThinking);
      expect(done.stopReason).toBe("max_tokens");
      expect(done.stopReason).not.toBe("end_turn");
    }
    expect(events.some((e) => e.type === "usage")).toBe(true);
    mockThinking = undefined;
  }, 15000);
});
