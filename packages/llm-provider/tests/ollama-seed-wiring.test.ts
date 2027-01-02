// Run: bun test packages/llm-provider/tests/ollama-seed-wiring.test.ts --timeout 15000
//
// CompletionRequest.seed (src/request-seed.ts) reaches the Ollama wire as
// `options.seed` at all three request sites in providers/local.ts: complete(),
// stream() and completeStructured(). Without a seed the `options` object has no
// `seed` key, so the wire is unchanged for every existing caller. Paired A/B
// harness runs depend on this to share one decoding path per pair.

import { describe, it, expect, mock, afterAll, beforeEach } from "bun:test";
import { Effect, Layer, Schema, Stream } from "effect";

// ─── Mock the `ollama` package BEFORE the provider module is imported ───
// Bun module mocks are process-global and leak across test FILES. Capture the
// real module and re-install it in afterAll so later files hit the real SDK.
const realOllamaModule = { ...(await import("ollama")) };
afterAll(() => {
  mock.module("ollama", () => realOllamaModule);
});

type ChatOpts = { readonly stream?: boolean; readonly format?: unknown; readonly options?: Record<string, unknown> };

const finalMessage = {
  model: "cogito:14b",
  message: { role: "assistant", content: JSON.stringify({ probability: 0.5 }), tool_calls: undefined },
  done: true,
  done_reason: "stop",
  prompt_eval_count: 10,
  eval_count: 5,
};

const makeMockStream = () => ({
  abort: () => {},
  [Symbol.asyncIterator]: async function* () {
    yield { message: { role: "assistant", content: "hi" }, done: false };
    yield { ...finalMessage, message: { role: "assistant", content: "" } };
  },
});

const sentOptions: Array<Record<string, unknown> | undefined> = [];
const sentPayloads: ChatOpts[] = [];

mock.module("ollama", () => ({
  Ollama: class MockOllama {
    constructor(_opts?: { host?: string }) {}
    chat = async (opts: ChatOpts) => {
      sentOptions.push(opts.options);
      sentPayloads.push(opts);
      return opts.stream ? makeMockStream() : finalMessage;
    };
    embed = async () => ({ embeddings: [[0.1]] });
    show = async () => ({ template: "default", capabilities: [] });
  },
}));

const { LocalProviderLive } = await import("../src/providers/local.js");
import { LLMService } from "../src/llm-service.js";
import { LLMConfig } from "../src/llm-config.js";
import { makeLLMConfig } from "./helpers/llm-config.js";

const makeLayer = (defaultSeed?: number) =>
  LocalProviderLive.pipe(
    Layer.provide(
      Layer.succeed(
        LLMConfig,
        makeLLMConfig({
          defaultProvider: "ollama",
          defaultModel: "cogito:14b",
          ollamaEndpoint: "http://localhost:11434",
          ...(defaultSeed !== undefined ? { defaultSeed } : {}),
        }),
      ),
    ),
  );

const layer = makeLayer();
// LLMConfig.defaultSeed: the run-level seed for callers (benchmarks, kernel
// runs) that do not build each CompletionRequest themselves.
const seededLayer = makeLayer(1234);

const messages = [{ role: "user" as const, content: "Say hi" }];
const ProbabilitySchema = Schema.Struct({ probability: Schema.Number });

const viaComplete = (seed?: number, withLayer = layer) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete({ messages, ...(seed !== undefined ? { seed } : {}) });
    }).pipe(Effect.provide(withLayer)),
  );

const viaStream = (seed?: number, withLayer = layer) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream({ messages, ...(seed !== undefined ? { seed } : {}) });
      return yield* Stream.runCollect(stream);
    }).pipe(Effect.provide(withLayer)),
  );

const viaStructured = (seed?: number, withLayer = layer) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.completeStructured({
        messages,
        outputSchema: ProbabilitySchema,
        ...(seed !== undefined ? { seed } : {}),
      });
    }).pipe(Effect.provide(withLayer)),
  );

const lastOptions = () => sentOptions[sentOptions.length - 1];
const lastPayload = () => sentPayloads[sentPayloads.length - 1];

beforeEach(() => {
  sentOptions.length = 0;
  sentPayloads.length = 0;
});

describe("Ollama provider — CompletionRequest.seed wiring", () => {
  const sites = [
    ["complete()", viaComplete],
    ["stream()", viaStream],
    ["completeStructured()", viaStructured],
  ] as const;

  for (const [name, call] of sites) {
    it(`${name} sends options.seed when the request sets a seed`, async () => {
      await call(42);
      expect(sentOptions.length).toBeGreaterThan(0);
      expect(lastOptions()?.seed).toBe(42);
    });

    it(`${name} sends no seed key when the request omits it`, async () => {
      await call();
      expect(sentOptions.length).toBeGreaterThan(0);
      expect(lastOptions()).not.toHaveProperty("seed");
    });

    it(`${name} passes seed 0 through (falsy seed is still a seed)`, async () => {
      await call(0);
      expect(lastOptions()?.seed).toBe(0);
    });

    it(`${name} sends LLMConfig.defaultSeed when the request has no seed`, async () => {
      await call(undefined, seededLayer);
      expect(sentOptions.length).toBeGreaterThan(0);
      expect(lastOptions()?.seed).toBe(1234);
    });

    it(`${name} lets the request seed override LLMConfig.defaultSeed`, async () => {
      await call(42, seededLayer);
      expect(lastOptions()?.seed).toBe(42);
    });
  }
});

describe("Ollama provider — CompletionRequest.responseFormat wiring", () => {
  const completeWithFormat = (responseFormat?: "json" | "text") =>
    Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete({
          messages,
          ...(responseFormat !== undefined ? { responseFormat } : {}),
        });
      }).pipe(Effect.provide(layer)),
    );

  it("complete() forwards format: 'json' when responseFormat is 'json'", async () => {
    await completeWithFormat("json");
    expect(sentPayloads.length).toBeGreaterThan(0);
    expect(lastPayload()?.format).toBe("json");
  });

  it("complete() omits format when responseFormat is unset", async () => {
    await completeWithFormat();
    expect(sentPayloads.length).toBeGreaterThan(0);
    expect(lastPayload()).not.toHaveProperty("format");
  });

  it("complete() omits format when responseFormat is 'text'", async () => {
    await completeWithFormat("text");
    expect(sentPayloads.length).toBeGreaterThan(0);
    expect(lastPayload()).not.toHaveProperty("format");
  });
});
