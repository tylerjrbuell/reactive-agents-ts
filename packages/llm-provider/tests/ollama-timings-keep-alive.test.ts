// Run: bun test packages/llm-provider/tests/ollama-timings-keep-alive.test.ts --timeout 15000
//
// Seam pins for providers/ollama-call-facts.ts, wired through the pinned
// providers/local.ts shell:
//
//   1. Ollama's nanosecond load_duration / prompt_eval_duration / eval_duration
//      / total_duration reach the caller as millisecond `timings` on
//      CompletionResponse (complete()) and on the stream's `usage` event
//      (stream()), so wall time can be split into load, prefill and decode.
//   2. `keep_alive` on the wire comes from LLMConfig.ollamaKeepAlive at all
//      three request sites (complete, stream, completeStructured), default "5m".

import { describe, it, expect, mock, afterAll, beforeEach } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";

// Bun module mocks are process-global and leak across test FILES. Capture the
// real module and re-install it in afterAll so later files hit the real SDK.
const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

type ChatOpts = { readonly stream?: boolean; readonly keep_alive?: string | number };

// Nanoseconds, as Ollama reports them.
const DURATIONS = {
  total_duration: 9_500_000_000,
  load_duration: 2_000_000_000,
  prompt_eval_duration: 1_500_000,
  eval_duration: 6_250_000_000,
};
const EXPECTED_TIMINGS = { loadMs: 2000, prefillMs: 1.5, prefillMsPerToken: 0.15, decodeMs: 6250, totalMs: 9500 };

let withDurations = true;
let customCompleteResponse: (() => Record<string, unknown>) | undefined;
let customStreamChunks: (() => Array<Record<string, unknown>>) | undefined;

const finalMessage = () => ({
  model: "cogito:14b",
  message: { role: "assistant", content: JSON.stringify({ probability: 0.5 }), tool_calls: undefined },
  done: true,
  done_reason: "stop",
  prompt_eval_count: 10,
  eval_count: 5,
  ...(withDurations ? DURATIONS : {}),
});

const makeMockStream = () => ({
  abort: () => {},
  [Symbol.asyncIterator]: async function* () {
    if (customStreamChunks) {
      for (const chunk of customStreamChunks()) {
        yield chunk;
      }
      return;
    }
    yield { message: { role: "assistant", content: "hi" }, done: false };
    yield { ...finalMessage(), message: { role: "assistant", content: "" } };
  },
});

const sentKeepAlive: Array<string | number | undefined> = [];

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string }) {}
    chat = async (opts: ChatOpts) => {
      sentKeepAlive.push(opts.keep_alive);
      if (opts.stream) return makeMockStream();
      return customCompleteResponse ? customCompleteResponse() : finalMessage();
    };
    embed = async () => ({ embeddings: [[0.1]] });
    show = async () => ({ template: "default", capabilities: [] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import { CompletionResponseSchema } from "../src/types.js";
import { makeLLMConfig } from "./helpers/llm-config.js";
import { ollamaTimings, ollamaUsage, resolveOllamaKeepAlive } from "../src/providers/ollama-call-facts.js";

const makeLayer = (ollamaKeepAlive?: string | number) =>
  LocalProviderLive.pipe(
    Layer.provide(
      Layer.succeed(
        LLMConfig,
        makeLLMConfig({
          defaultProvider: "ollama",
          defaultModel: "cogito:14b",
          ollamaEndpoint: "http://localhost:11434",
          ...(ollamaKeepAlive !== undefined ? { ollamaKeepAlive } : {}),
        }),
      ),
    ),
  );

const messages = [{ role: "user" as const, content: "Say hi" }];
const ProbabilitySchema = Schema.Struct({ probability: Schema.Number });

const viaComplete = (layer = makeLayer()) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages });
    }).pipe(Effect.provide(layer)),
  );

const viaStream = (layer = makeLayer()) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({ messages });
      return Array.from(yield* Stream.runCollect(stream));
    }).pipe(Effect.provide(layer)),
  );

const viaStructured = (layer = makeLayer()) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.completeStructured({ messages, outputSchema: ProbabilitySchema });
    }).pipe(Effect.provide(layer)),
  );

beforeEach(() => {
  sentKeepAlive.length = 0;
  withDurations = true;
  customCompleteResponse = undefined;
  customStreamChunks = undefined;
});

describe("Ollama provider: load / prefill / decode timings", () => {
  it("complete() carries the server-measured split in ms on response.timings", async () => {
    const response = await viaComplete();
    expect(response.timings).toEqual(EXPECTED_TIMINGS);
    // The field is part of the public response schema, not an ad-hoc key.
    expect(Schema.decodeUnknownSync(CompletionResponseSchema)(response).timings).toEqual(EXPECTED_TIMINGS);
  });

  it("stream() carries the same split on the usage event", async () => {
    const events = await viaStream();
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type).toBe("usage");
    expect(usage && usage.type === "usage" ? usage.timings : undefined).toEqual(EXPECTED_TIMINGS);
  });

  it("a response without durations attaches no timings key (absent = unreported)", async () => {
    withDurations = false;
    const response = await viaComplete();
    expect(response).not.toHaveProperty("timings");
    const events = await viaStream();
    const usage = events.find((e) => e.type === "usage");
    expect(usage).not.toHaveProperty("timings");
  });

  it("usage counts are unchanged by the shared ollamaUsage shaping", async () => {
    const response = await viaComplete();
    expect(response.usage.inputTokens).toBe(10);
    expect(response.usage.outputTokens).toBe(5);
    expect(response.usage.totalTokens).toBe(15);
  });

  it("ollamaTimings keeps only the durations reported and skips non-finite ones", () => {
    expect(ollamaTimings({ eval_duration: 3_000_000 })).toEqual({ decodeMs: 3 });
    expect(ollamaTimings({ load_duration: Number.NaN })).toBeUndefined();
    expect(ollamaTimings({})).toBeUndefined();
  });

  it("ollamaTimings computes prefillMsPerToken for cold vs warm KV prefills and omits on missing/zero/non-finite inputs", () => {
    // Cold prefill: 1000 tokens in 500ms -> 0.5 ms/tok
    const cold = ollamaTimings({
      prompt_eval_duration: 500_000_000,
      prompt_eval_count: 1000,
    });
    expect(cold).toEqual({ prefillMs: 500, prefillMsPerToken: 0.5 });

    // Warm KV-cache hit: 1000 tokens in 25ms -> 0.025 ms/tok
    const warm = ollamaTimings({
      prompt_eval_duration: 25_000_000,
      prompt_eval_count: 1000,
    });
    expect(warm).toEqual({ prefillMs: 25, prefillMsPerToken: 0.025 });
    expect(warm!.prefillMsPerToken!).toBeLessThan(cold!.prefillMsPerToken!);

    // Zero or missing denominators / durations -> omitted
    expect(ollamaTimings({ prompt_eval_duration: 50_000_000, prompt_eval_count: 0 })).toEqual({ prefillMs: 50 });
    expect(ollamaTimings({ prompt_eval_duration: 0, prompt_eval_count: 100 })).toEqual({ prefillMs: 0 });
    expect(ollamaTimings({ prompt_eval_duration: 50_000_000 })).toEqual({ prefillMs: 50 });
    expect(ollamaTimings({ prompt_eval_duration: 50_000_000, prompt_eval_count: Number.NaN })).toEqual({
      prefillMs: 50,
    });
  });
});

describe("Ollama provider: configurable keep_alive", () => {
  const sites = [
    ["complete()", viaComplete],
    ["stream()", viaStream],
    ["completeStructured()", viaStructured],
  ] as const;

  for (const [name, call] of sites) {
    it(`${name} sends keep_alive "5m" when LLMConfig.ollamaKeepAlive is unset`, async () => {
      await call();
      expect(sentKeepAlive.length).toBeGreaterThan(0);
      expect(sentKeepAlive.every((k) => k === "5m")).toBe(true);
    });

    it(`${name} sends LLMConfig.ollamaKeepAlive when set`, async () => {
      await call(makeLayer("30m"));
      expect(sentKeepAlive.length).toBeGreaterThan(0);
      expect(sentKeepAlive.every((k) => k === "30m")).toBe(true);
    });

    it(`${name} passes keep_alive 0 through (unload after the call)`, async () => {
      await call(makeLayer(0));
      expect(sentKeepAlive.every((k) => k === 0)).toBe(true);
    });
  }

  it("createLLMProviderLayer modelParams.ollamaKeepAlive reaches the wire (builder seam)", async () => {
    const { createLLMProviderLayer } = await import("../src/runtime.js");
    const layer = createLLMProviderLayer("ollama", undefined, "cogito:14b", { ollamaKeepAlive: "1h" }, false);
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({ messages });
      }).pipe(Effect.provide(layer)),
    );
    expect(sentKeepAlive.length).toBeGreaterThan(0);
    expect(sentKeepAlive.every((k) => k === "1h")).toBe(true);
  });

  it("resolveOllamaKeepAlive defaults to 5m", () => {
    expect(resolveOllamaKeepAlive({})).toBe("5m");
    expect(resolveOllamaKeepAlive({ ollamaKeepAlive: -1 })).toBe(-1);
  });
});

describe("Ollama provider: usage telemetry (prompt_eval_count / eval_count)", () => {
  it("ollamaUsage parses numeric and numeric-string counts and ignores invalid/negative values", () => {
    const numeric = ollamaUsage({ prompt_eval_count: 120, eval_count: 45 });
    expect(numeric.inputTokens).toBe(120);
    expect(numeric.outputTokens).toBe(45);
    expect(numeric.totalTokens).toBe(165);

    const zero = ollamaUsage({ prompt_eval_count: 0, eval_count: 0 });
    expect(zero.inputTokens).toBe(0);
    expect(zero.outputTokens).toBe(0);
    expect(zero.totalTokens).toBe(0);

    const fromStrings = ollamaUsage({
      prompt_eval_count: "321",
      eval_count: "79",
    });
    expect(fromStrings.inputTokens).toBe(321);
    expect(fromStrings.outputTokens).toBe(79);
    expect(fromStrings.totalTokens).toBe(400);

    const invalid = ollamaUsage({
      prompt_eval_count: Number.NaN,
      eval_count: -5,
    });
    expect(invalid.inputTokens).toBeUndefined();
    expect(invalid.outputTokens).toBeUndefined();
    expect(invalid.totalTokens).toBe(0);
  });

  it("complete() emits numeric inputTokens/outputTokens/totalTokens even for numeric-string counts", async () => {
    customCompleteResponse = () => ({
      ...finalMessage(),
      prompt_eval_count: "250",
      eval_count: "50",
    });
    const response = await viaComplete();
    expect(response.usage.inputTokens).toBe(250);
    expect(response.usage.outputTokens).toBe(50);
    expect(response.usage.totalTokens).toBe(300);
  });

  it("stream() emits numeric usage from the done chunk", async () => {
    const events = await viaStream();
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type).toBe("usage");
    if (usage?.type === "usage") {
      expect(usage.usage.inputTokens).toBe(10);
      expect(usage.usage.outputTokens).toBe(5);
      expect(usage.usage.totalTokens).toBe(15);
    }
  });

  it("stream() preserves prompt_eval_count and eval_count when split across chunks", async () => {
    customStreamChunks = () => [
      { message: { role: "assistant", content: "hello " }, done: false, prompt_eval_count: 140 },
      { message: { role: "assistant", content: "world" }, done: false },
      { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", eval_count: 35, ...DURATIONS },
    ];
    const events = await viaStream();
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type).toBe("usage");
    if (usage?.type === "usage") {
      expect(usage.usage.inputTokens).toBe(140);
      expect(usage.usage.outputTokens).toBe(35);
      expect(usage.usage.totalTokens).toBe(175);
      expect(usage.timings).toEqual({ ...EXPECTED_TIMINGS, prefillMsPerToken: 0.011 });
    }
  });

  it("stream() still emits content_complete and usage when the iterator closes without done: true", async () => {
    customStreamChunks = () => [
      { message: { role: "assistant", content: "partial" }, done: false, prompt_eval_count: 88, eval_count: 12 },
    ];
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({ messages, timeoutMs: 500 });
        return Array.from(yield* Stream.runCollect(stream));
      }).pipe(Effect.provide(makeLayer())),
    );
    const completeEv = events.find((e) => e.type === "content_complete");
    expect(completeEv?.type).toBe("content_complete");
    if (completeEv?.type === "content_complete") {
      expect(completeEv.content).toBe("partial");
    }
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type).toBe("usage");
    if (usage?.type === "usage") {
      expect(usage.usage.inputTokens).toBe(88);
      expect(usage.usage.outputTokens).toBe(12);
      expect(usage.usage.totalTokens).toBe(100);
    }
  });

  it("forced-tool stream() (toolChoice: 'required') emits numeric usage and timings", async () => {
    customCompleteResponse = () => ({
      model: "cogito:14b",
      message: {
        role: "assistant",
        content: JSON.stringify({ tool: "search", arguments: { q: "ollama" } }),
      },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 210,
      eval_count: 24,
      ...DURATIONS,
    });
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const stream = yield* llm.stream({
          messages,
          toolChoice: "required",
          tools: [
            {
              name: "search",
              description: "Search",
              inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
            },
          ],
        });
        return Array.from(yield* Stream.runCollect(stream));
      }).pipe(Effect.provide(makeLayer())),
    );
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.type).toBe("usage");
    if (usage?.type === "usage") {
      expect(usage.usage.inputTokens).toBe(210);
      expect(usage.usage.outputTokens).toBe(24);
      expect(usage.usage.totalTokens).toBe(234);
      expect(usage.timings).toEqual({ ...EXPECTED_TIMINGS, prefillMsPerToken: 0.007 });
    }
  });
});
