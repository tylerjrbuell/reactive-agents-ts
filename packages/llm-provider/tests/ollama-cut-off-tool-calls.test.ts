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

const toolCalls = [{ function: { name: "file-write", arguments: { path: "a.ts" } } }];

const completeResponse = () => ({
  model: "llama3.2",
  message: { role: "assistant", content: "", tool_calls: toolCalls },
  done: true,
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
    chat = async (opts: { stream?: boolean }) =>
      opts.stream === true ? makeMockStream() : completeResponse();
    show = async (_opts: { model: string }) => ({ capabilities: ["tools"] });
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
    const res = await runComplete();
    expect(res.toolCalls?.length).toBe(1);
    expect(res.stopReason).toBe("max_tokens");
    expect(res.toolCalls?.[0]?.truncated).toBe(true);
  }, 15000);

  it("complete(): stop + tool_calls stays tool_use, call not marked", async () => {
    doneReason = "stop";
    const res = await runComplete();
    expect(res.stopReason).toBe("tool_use");
    expect(res.toolCalls?.[0]?.truncated).toBeUndefined();
  }, 15000);

  it("stream(): length + tool_calls -> content_complete stopReason max_tokens", async () => {
    doneReason = "length";
    expect(await runStreamStop()).toBe("max_tokens");
  }, 15000);

  it("stream(): stop + tool_calls -> content_complete stopReason tool_use", async () => {
    doneReason = "stop";
    expect(await runStreamStop()).toBe("tool_use");
  }, 15000);
});
