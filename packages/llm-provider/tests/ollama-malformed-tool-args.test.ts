// Run: bun run repo test packages/llm-provider/tests/ollama-malformed-tool-args.test.ts
import { describe, it, expect, mock, beforeAll, beforeEach, afterAll } from "bun:test";
import { Effect, Layer, Stream } from "effect";

// Capture the real `ollama` module before mocking and restore it in `afterAll`
// so Bun's process-global module mock never leaks into subsequent test files.
const realOllamaModule = { ...(await import("ollama")) };

const TEST_ENDPOINT = "http://127.0.0.1:19434";
const TEST_MODEL = "gemma4:e4b";
const GEMMA4_MALFORMED_ARGS =
  'invalid arguments in call to tool "todo": invalid character \'<\' looking for beginning of value repair failed to produce valid JSON arguments';

type MockChatImpl = (opts: unknown) => Promise<unknown>;
let chatImpl: MockChatImpl = async () => ({
  async *[Symbol.asyncIterator]() {
    yield {
      model: TEST_MODEL,
      message: { role: "assistant", content: "ok" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 10,
      eval_count: 4,
    };
  },
  abort() {},
});

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: unknown) {}
    chat = (opts: unknown) => chatImpl(opts);
    show = async () => ({ capabilities: ["tools"] });
    embed = async () => ({ embeddings: [[0.1]] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
const { inlineProbeCache } = await import("../src/providers/ollama-thinking.js");
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import { fallbackCapability } from "../src/capability.js";
import { makeLLMConfig } from "./helpers/llm-config.js";
import type { StreamEvent } from "../src/types.js";

const CACHE_KEY = `${TEST_ENDPOINT}::${TEST_MODEL}`;

beforeAll(() => {
  inlineProbeCache.set(CACHE_KEY, {
    ...fallbackCapability("ollama", TEST_MODEL),
    recommendedNumCtx: 8192,
    maxContextTokens: 32768,
    supportsStreamingToolCalls: true,
    toolCallDialect: "native",
    source: "probe",
  });
});

afterAll(() => {
  inlineProbeCache.delete(CACHE_KEY);
  mock.module("ollama", () => realOllamaModule);
});

beforeEach(() => {
  chatImpl = async () => ({
    async *[Symbol.asyncIterator]() {
      yield {
        model: TEST_MODEL,
        message: { role: "assistant", content: "ok" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 10,
        eval_count: 4,
      };
    },
    abort() {},
  });
});

const makeLayer = () =>
  LocalProviderLive.pipe(
    Layer.provide(
      Layer.succeed(
        LLMConfig,
        makeLLMConfig({
          defaultProvider: "ollama",
          defaultModel: TEST_MODEL,
          ollamaEndpoint: TEST_ENDPOINT,
        }),
      ),
    ),
  );

const makeSuccessStream = (content: string) => ({
  async *[Symbol.asyncIterator]() {
    yield {
      model: TEST_MODEL,
      message: { role: "assistant", content },
      done: false,
    };
    yield {
      model: TEST_MODEL,
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 12,
      eval_count: 6,
    };
  },
  abort() {},
});

describe("LocalProviderLive.stream() — Ollama gemma4:e4b malformed tool-args recovery", () => {
  it("resamples with zero delay before first emission when attempt 1 rejects with HTTP 400 malformed tool args and attempt 2 succeeds", async () => {
    let attempts = 0;
    chatImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject({ status_code: 400, message: GEMMA4_MALFORMED_ARGS });
      }
      return makeSuccessStream("recovered after 400");
    };

    const started = Date.now();
    const events = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({
        messages: [{ role: "user", content: "add a todo" }],
        model: TEST_MODEL,
      });
      return yield* Stream.runCollect(stream).pipe(Effect.map((c) => [...c]));
    }).pipe(Effect.provide(makeLayer()), Effect.runPromise);

    const elapsedMs = Date.now() - started;
    expect(attempts).toBe(2);
    expect(elapsedMs).toBeLessThan(500);
    expect(events.some((e) => e.type === "text_delta" && e.text === "recovered after 400")).toBe(true);
    expect(events.some((e) => e.type === "content_complete" && e.content === "recovered after 400")).toBe(true);
  }, 15000);

  it("resamples with zero delay when attempt 1 fails inside the stream iterator before any emission (raw Ollama JSON error body)", async () => {
    let attempts = 0;
    const rawJsonBody = JSON.stringify({ error: GEMMA4_MALFORMED_ARGS });
    chatImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          async *[Symbol.asyncIterator]() {
            yield* [];
            throw { message: rawJsonBody };
          },
          abort() {},
        };
      }
      return makeSuccessStream("recovered after stream chunk error");
    };

    const started = Date.now();
    const events = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({
        messages: [{ role: "user", content: "add a todo" }],
        model: TEST_MODEL,
      });
      return yield* Stream.runCollect(stream).pipe(Effect.map((c) => [...c]));
    }).pipe(Effect.provide(makeLayer()), Effect.runPromise);

    expect(attempts).toBe(2);
    expect(Date.now() - started).toBeLessThan(500);
    expect(
      events.some((e) => e.type === "content_complete" && e.content === "recovered after stream chunk error"),
    ).toBe(true);
  }, 15000);

  it("surfaces LLMMalformedOutputError without resampling or duplicating deltas when failure happens after first emission", async () => {
    let attempts = 0;
    const observed: StreamEvent[] = [];

    chatImpl = async () => {
      attempts += 1;
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            model: TEST_MODEL,
            message: { role: "assistant", content: "partial-output" },
            done: false,
          };
          throw { status_code: 500, message: GEMMA4_MALFORMED_ARGS };
        },
        abort() {},
      };
    };

    const error = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({
        messages: [{ role: "user", content: "add a todo" }],
        model: TEST_MODEL,
      });
      return yield* Stream.runForEach(stream, (event) =>
        Effect.sync(() => {
          observed.push(event);
        }),
      );
    }).pipe(Effect.provide(makeLayer()), Effect.flip, Effect.runPromise);

    expect(attempts).toBe(1);
    expect(error._tag).toBe("LLMMalformedOutputError");
    expect((error as { errorClass?: string }).errorClass).toBe("malformed_output");
    expect((error as { retryable?: boolean }).retryable).toBe(true);
    expect((error as { status?: number }).status).toBe(500);
    expect(observed).toEqual([{ type: "text_delta", text: "partial-output" }]);
  }, 15000);

  it("exhausts the 1 + 3 resample budget with zero delay and surfaces LLMMalformedOutputError when every attempt fails", async () => {
    let attempts = 0;
    chatImpl = async () => {
      attempts += 1;
      return Promise.reject({ status_code: 400, message: GEMMA4_MALFORMED_ARGS });
    };

    const started = Date.now();
    const error = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({
        messages: [{ role: "user", content: "add a todo" }],
        model: TEST_MODEL,
      });
      return yield* Stream.runCollect(stream);
    }).pipe(Effect.provide(makeLayer()), Effect.flip, Effect.runPromise);

    expect(attempts).toBe(4);
    expect(Date.now() - started).toBeLessThan(500);
    expect(error._tag).toBe("LLMMalformedOutputError");
    expect(error.message).toBe(GEMMA4_MALFORMED_ARGS);
  }, 15000);

  it("does NOT resample a boundary near-miss HTTP 400 invalid_param error", async () => {
    let attempts = 0;
    chatImpl = async () => {
      attempts += 1;
      return Promise.reject({
        status_code: 400,
        message: "invalid character '<' looking for beginning of value",
      });
    };

    const error = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({
        messages: [{ role: "user", content: "add a todo" }],
        model: TEST_MODEL,
      });
      return yield* Stream.runCollect(stream);
    }).pipe(Effect.provide(makeLayer()), Effect.flip, Effect.runPromise);

    expect(attempts).toBe(1);
    expect(error._tag).toBe("LLMError");
    expect((error as { errorClass?: string }).errorClass).toBe("invalid_param");
    expect((error as { retryable?: boolean }).retryable).toBe(false);
  }, 15000);
});
