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
const EXPECTED_TIMINGS = { loadMs: 2000, prefillMs: 1.5, decodeMs: 6250, totalMs: 9500 };

let withDurations = true;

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
      return opts.stream ? makeMockStream() : finalMessage();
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
import { ollamaTimings, resolveOllamaKeepAlive } from "../src/providers/ollama-call-facts.js";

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
