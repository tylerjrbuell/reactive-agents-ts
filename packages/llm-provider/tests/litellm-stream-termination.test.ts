// Run: bun test packages/llm-provider/tests/litellm-stream-termination.test.ts --timeout 15000
//
// A LiteLLM stream must always end: after an error chunk, and when the body
// closes without [DONE]. It used to hang forever awaiting more chunks.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { fetchStub } from "./helpers/fetch-stub.js";
import { Effect, Either, Layer, Stream } from "effect";
import type { LLMService as LLMServiceType } from "../src/index.js";
import type { StreamEvent } from "../src/types.js";

type Mode = "error-chunk" | "eof-no-done" | "eof-after-finish" | "normal";
let mode: Mode = "normal";

const textFrame = JSON.stringify({ choices: [{ delta: { content: "hel" }, finish_reason: null }] });
const finishFrame = JSON.stringify({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] });

const body = (frames: ReadonlyArray<string>, done: boolean): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${frame}\n\n`));
      if (done) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
};

const originalFetch = globalThis.fetch;
const mockFetch = fetchStub(async () => {
  switch (mode) {
    case "error-chunk":
      return new Response(
        body([textFrame, JSON.stringify({ error: { message: "upstream exploded", type: "server_error" } })], false),
        { status: 200 },
      );
    case "eof-no-done":
      return new Response(body([textFrame], false), { status: 200 });
    case "eof-after-finish":
      return new Response(body([textFrame, finishFrame], false), { status: 200 });
    default:
      return new Response(body([textFrame, finishFrame], true), { status: 200 });
  }
});

let LiteLLMProviderLive: Layer.Layer<LLMServiceType>;
let LLMConfig: (typeof import("../src/index.js"))["LLMConfig"];
let LLMService: (typeof import("../src/index.js"))["LLMService"];

beforeAll(async () => {
  globalThis.fetch = mockFetch;
  const mod = await import("../src/index.js");
  LiteLLMProviderLive = mod.LiteLLMProviderLive as Layer.Layer<LLMServiceType>;
  LLMConfig = mod.LLMConfig;
  LLMService = mod.LLMService;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

const makeLayer = () =>
  LiteLLMProviderLive.pipe(
    Layer.provide(
      Layer.succeed(LLMConfig, {
        defaultProvider: "litellm" as const,
        defaultModel: "openai/gpt-4o-mini",
        embeddingConfig: { model: "text-embedding-3-small", dimensions: 3, provider: "openai" as const, batchSize: 100 },
        supportsPromptCaching: false,
        maxRetries: 0,
        timeoutMs: 30_000,
        defaultMaxTokens: 1024,
        defaultTemperature: 0.7,
      }),
    ),
  ) as Layer.Layer<LLMServiceType, unknown>;

const collect = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const s = yield* llm.stream({ messages: [{ role: "user", content: "hi" }], model: "openai/gpt-4o-mini" });
      const events: StreamEvent[] = [];
      const outcome = yield* Stream.runForEach(s, (e) => Effect.sync(() => void events.push(e))).pipe(
        Effect.timeout("3 seconds"),
        Effect.either,
      );
      return { events, outcome };
    }).pipe(Effect.provide(makeLayer())),
  );

const failMessage = (o: Either.Either<unknown, unknown>): string =>
  Either.isLeft(o) ? String((o.left as { message?: string }).message) : "";

describe("LiteLLM stream termination", () => {
  it("error chunk: stream fails with the upstream message, does not hang", async () => {
    mode = "error-chunk";
    const { outcome } = await collect();
    expect(Either.isLeft(outcome)).toBe(true);
    expect(failMessage(outcome)).toContain("upstream exploded");
  }, 15000);

  it("EOF without [DONE] and no finish_reason: fails, does not hang", async () => {
    mode = "eof-no-done";
    const { outcome } = await collect();
    expect(Either.isLeft(outcome)).toBe(true);
    expect(failMessage(outcome)).toMatch(/ended|terminat|DONE/i);
  }, 15000);

  it("EOF without [DONE] after a finish_reason: completes", async () => {
    mode = "eof-after-finish";
    const { events, outcome } = await collect();
    expect(Either.isRight(outcome)).toBe(true);
    const done = events.find((e) => e.type === "content_complete");
    expect(done?.type === "content_complete" ? done.content : undefined).toBe("hello");
  }, 15000);

  it("normal stream with [DONE]: unchanged", async () => {
    mode = "normal";
    const { events, outcome } = await collect();
    expect(Either.isRight(outcome)).toBe(true);
    expect(events.filter((e) => e.type === "content_complete")).toHaveLength(1);
  }, 15000);
});
