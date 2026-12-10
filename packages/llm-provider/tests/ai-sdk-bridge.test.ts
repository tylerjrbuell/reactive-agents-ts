/**
 * Conformance: the Vercel AI SDK bridge (`.withProvider("ai-sdk", { model })`)
 * against a fake `LanguageModelV2`. Pins the LLMService contract every
 * provider meets: tools reach BOTH complete() and stream(), native tool calls
 * map both ways, stream event order, usage honesty, error mapping, abort.
 */
import { describe, expect, it } from "bun:test";
import { Cause, Chunk, Effect, Exit, Fiber, Stream } from "effect";
import { createLLMProviderLayer } from "../src/runtime.js";
import { LLMService } from "../src/llm-service.js";
import type { CompletionRequest, StreamEvent } from "../src/types.js";
import type { AiSdkLanguageModel, AiSdkStreamPart } from "../src/providers/ai-sdk-messages.js";
import { makeFakeAiSdkModel } from "./helpers/fake-ai-sdk-model.js";
import { mapProviderError } from "../src/provider-error.js";
import { normalizeAiSdkError } from "../src/providers/ai-sdk-bridge.js";

const layerFor = (model: AiSdkLanguageModel | undefined) =>
  createLLMProviderLayer("ai-sdk", undefined, undefined, { languageModel: model }, false);

const run = <A, E>(model: AiSdkLanguageModel | undefined, f: (llm: typeof LLMService.Service) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* f(llm);
    }).pipe(Effect.provide(layerFor(model))),
  );

const runExit = <A, E>(model: AiSdkLanguageModel | undefined, f: (llm: typeof LLMService.Service) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.exit(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* f(llm);
      }).pipe(Effect.provide(layerFor(model))),
    ),
  );

const collect = (request: CompletionRequest, model: AiSdkLanguageModel): Promise<readonly StreamEvent[]> =>
  run(model, (llm) =>
    Effect.flatMap(llm.stream(request), (s) => Stream.runCollect(s).pipe(Effect.map(Chunk.toReadonlyArray))),
  );

const failureOf = <E>(exit: Exit.Exit<unknown, E>): unknown => {
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Cause.failureOption(exit.cause);
  return failure._tag === "Some" ? failure.value : undefined;
};

const tool = {
  name: "get-weather",
  description: "Weather lookup",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

describe("ai-sdk bridge: complete()", () => {
  it("maps text, usage and the model id", async () => {
    const fake = makeFakeAiSdkModel({
      modelId: "m-1",
      generate: { content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }], usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "hi" }], systemPrompt: "be brief" }));
    expect(res.content).toBe("Hello");
    expect(res.stopReason).toBe("end_turn");
    expect(res.model).toBe("m-1");
    expect(res.usage.inputTokens).toBe(10);
    expect(res.usage.outputTokens).toBe(4);
    expect(res.usage.totalTokens).toBe(14);
    // The system prompt goes first, then the user turn.
    const prompt = fake.generateCalls[0]!.prompt;
    expect(prompt[0]).toEqual({ role: "system", content: "be brief" });
    expect(prompt[1]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
  });

  it("passes tools to the model and maps native tool calls back", async () => {
    const fake = makeFakeAiSdkModel({
      generate: {
        content: [
          { type: "reasoning", text: "thinking..." },
          { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: '{"city":"Paris"}' },
          { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: "not json" },
        ],
        finishReason: "tool-calls",
      },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "weather?" }], tools: [tool] }));
    const sent = fake.generateCalls[0]!;
    expect(sent.tools?.[0]).toMatchObject({ type: "function", name: "get-weather", description: "Weather lookup" });
    expect(res.stopReason).toBe("tool_use");
    expect(res.thinking).toBe("thinking...");
    expect(res.toolCalls?.[0]).toEqual({ id: "c1", name: "get-weather", input: { city: "Paris" } });
    // Unparseable arguments stay visible to RA's healing pipeline as { raw }.
    expect(res.toolCalls?.[1]?.input).toEqual({ raw: "not json" });
  });

  it("skips provider-executed tool calls", async () => {
    const fake = makeFakeAiSdkModel({
      generate: { content: [{ type: "tool-call", toolCallId: "p1", toolName: "web_search", input: "{}", providerExecuted: true }, { type: "text", text: "done" }] },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }], tools: [tool] }));
    expect(res.toolCalls).toBeUndefined();
    expect(res.stopReason).toBe("end_turn");
  });

  it("maps length to max_tokens and forwards sampling params", async () => {
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: "cut" }], finishReason: "length" } });
    const res = await run(fake.model, (llm) =>
      llm.complete({ messages: [{ role: "user", content: "x" }], maxTokens: 77, temperature: 0.3, stopSequences: ["END"] }),
    );
    expect(res.stopReason).toBe("max_tokens");
    expect(fake.generateCalls[0]).toMatchObject({ maxOutputTokens: 77, temperature: 0.3, stopSequences: ["END"] });
  });

  it("forces a tool call when toolChoice is required", async () => {
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: "x" }] } });
    await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }], tools: [tool], toolChoice: "required" }));
    expect(fake.generateCalls[0]!.toolChoice).toEqual({ type: "required" });
  });

  it("round-trips tool calls and results with the tool name from the call", async () => {
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: "ok" }] } });
    await run(fake.model, (llm) =>
      llm.complete({
        messages: [
          { role: "user", content: "weather?" },
          { role: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: "c1", name: "get-weather", input: { city: "Paris" } }, { type: "tool_use", id: "c2", name: "get-weather", input: { city: "Rome" } }] },
          { role: "tool", toolCallId: "c1", content: "sunny" },
          { role: "tool", toolCallId: "c2", toolName: "get-weather", content: "rainy" },
        ],
      }),
    );
    const prompt = fake.generateCalls[0]!.prompt;
    expect(prompt[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "checking" },
        { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: { city: "Paris" } },
        { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: { city: "Rome" } },
      ],
    });
    // Consecutive results merge into one tool message; the name comes from the assistant call.
    expect(prompt[2]).toEqual({
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "get-weather", output: { type: "text", value: "sunny" } },
        { type: "tool-result", toolCallId: "c2", toolName: "get-weather", output: { type: "text", value: "rainy" } },
      ],
    });
    expect(prompt).toHaveLength(3);
  });
});

describe("ai-sdk bridge: usage", () => {
  it("reports absent counts as absent and an unknown price as unknown (never free)", async () => {
    const fake = makeFakeAiSdkModel({ provider: "amazon-bedrock", modelId: "anthropic.claude-x", generate: { content: [{ type: "text", text: "x" }], usage: { outputTokens: 5 } } });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.inputTokens).toBeUndefined();
    expect(res.usage.outputTokens).toBe(5);
    expect(res.usage.priceSource).toBe("unknown");
    expect(res.usage.estimatedCost).toBeUndefined();
  });

  it("maps cached and reasoning tokens and leaves cached usage unpriced", async () => {
    const fake = makeFakeAiSdkModel({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: { content: [{ type: "text", text: "x" }], usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cachedInputTokens: 400, reasoningTokens: 30 } },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.cacheReadInputTokens).toBe(400);
    expect(res.usage.reasoningTokens).toBe(30);
    expect(res.usage.priceSource).toBe("unknown");
  });

  it("prices from the PriceBook when the model id is known and nothing was cached", async () => {
    const fake = makeFakeAiSdkModel({
      provider: "openai.chat",
      modelId: "gpt-4o",
      generate: { content: [{ type: "text", text: "x" }], usage: { inputTokens: 1000, outputTokens: 100 } },
    });
    const res = await run(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect(res.usage.priceSource).toBe("price-book");
    expect(res.usage.estimatedCost).toBeGreaterThan(0);
  });
});

describe("ai-sdk bridge: stream()", () => {
  it("passes tools to doStream and emits events in order", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [
        { type: "text-delta", id: "t", delta: "Hel" },
        { type: "reasoning-delta", id: "r", delta: "hmm" },
        { type: "text-delta", id: "t", delta: "lo" },
        // Spec parts the bridge deliberately ignores (the final tool-call carries the whole input).
        { type: "tool-input-start", id: "c1", toolName: "get-weather" } as AiSdkStreamPart,
        { type: "tool-input-delta", id: "c1", delta: '{"city"' } as AiSdkStreamPart,
        { type: "tool-call", toolCallId: "c1", toolName: "get-weather", input: '{"city":"Paris"}' },
        { type: "tool-call", toolCallId: "c2", toolName: "get-weather", input: '{"city":"Rome"}' },
        { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 8, outputTokens: 3 } },
      ],
    });
    const events = await collect({ messages: [{ role: "user", content: "weather?" }], tools: [tool] }, fake.model);
    expect(fake.streamCalls[0]!.tools?.[0]?.name).toBe("get-weather");
    expect(events.map((e) => e.type)).toEqual([
      "text_delta",
      "thinking_delta",
      "text_delta",
      "tool_use_start",
      "tool_use_delta",
      "tool_use_start",
      "tool_use_delta",
      "content_complete",
      "usage",
    ]);
    // Each call's arguments travel whole, paired with its own start event.
    expect(events[3]).toEqual({ type: "tool_use_start", id: "c1", name: "get-weather" });
    expect(events[4]).toEqual({ type: "tool_use_delta", input: '{"city":"Paris"}' });
    expect(events[6]).toEqual({ type: "tool_use_delta", input: '{"city":"Rome"}' });
    expect(events[7]).toMatchObject({ type: "content_complete", content: "Hello", thinking: "hmm", stopReason: "tool_use" });
    expect(events[8]).toMatchObject({ type: "usage", usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } });
  });

  it("emits no usage event when the model reported no counts", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [{ type: "text-delta", id: "t", delta: "hi" }, { type: "finish", finishReason: "stop", usage: {} }],
    });
    const events = await collect({ messages: [{ role: "user", content: "x" }] }, fake.model);
    expect(events.map((e) => e.type)).toEqual(["text_delta", "content_complete"]);
  });

  it("maps a length finish to max_tokens on content_complete", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [{ type: "text-delta", id: "t", delta: "cut" }, { type: "finish", finishReason: "length", usage: { inputTokens: 1, outputTokens: 1 } }],
    });
    const events = await collect({ messages: [{ role: "user", content: "x" }] }, fake.model);
    expect(events.find((e) => e.type === "content_complete")).toMatchObject({ stopReason: "max_tokens" });
  });

  it("fails the stream with a mapped error on an error part", async () => {
    const fake = makeFakeAiSdkModel({
      stream: [{ type: "text-delta", id: "t", delta: "x" }, { type: "error", error: Object.assign(new Error("Unauthorized: invalid api key"), { statusCode: 401 }) }],
    });
    const exit = await runExit(fake.model, (llm) =>
      Effect.flatMap(llm.stream({ messages: [{ role: "user", content: "x" }] }), (s) => Stream.runCollect(s)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect((failureOf(exit) as { _tag: string })._tag).toBe("LLMError");
  });
});

describe("ai-sdk bridge: errors", () => {
  // Mapper-level (a rate limit is retried with backoff, which would make an end-to-end case slow).
  it("maps a 429 with response headers to LLMRateLimitError honoring retry-after", () => {
    const raw = Object.assign(new Error("Rate limit exceeded"), { statusCode: 429, responseHeaders: { "retry-after": "7" } });
    const err = mapProviderError(normalizeAiSdkError(raw), "ai-sdk", "m") as { _tag: string; retryAfterMs: number };
    expect(err._tag).toBe("LLMRateLimitError");
    expect(err.retryAfterMs).toBe(7000);
  });

  it("maps other provider failures to a typed LLM error without leaking the raw object", async () => {
    const fake = makeFakeAiSdkModel({
      generate: () => Promise.reject(Object.assign(new Error("Bad request: nope"), { statusCode: 400 })),
    });
    const exit = await runExit(fake.model, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    const err = failureOf(exit) as { _tag: string; message: string; status?: number };
    expect(err._tag).toBe("LLMError");
    expect(err.status).toBe(400);
    expect(err.message).toContain("nope");
  });

  it("fails every model call, with the fix named, when no model was given", async () => {
    const exit = await runExit(undefined, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect((failureOf(exit) as { message: string }).message).toContain('.withProvider("ai-sdk", { model');
  });

  it("rejects a model of another spec version, naming the fix", async () => {
    const fake = makeFakeAiSdkModel({});
    // A model of a later spec, as a JS caller could pass one (the type says "v2").
    const v3: AiSdkLanguageModel = { ...fake.model, specificationVersion: "v3" as never };
    const exit = await runExit(v3, (llm) => llm.complete({ messages: [{ role: "user", content: "x" }] }));
    expect((failureOf(exit) as { message: string }).message).toContain('implements "v3"');
  });

  it("cannot embed: fails with a typed error", async () => {
    const fake = makeFakeAiSdkModel({});
    const exit = await runExit(fake.model, (llm) => llm.embed(["a"]));
    expect((failureOf(exit) as { message: string }).message).toContain("cannot embed");
  });
});

describe("ai-sdk bridge: cancellation and structured output", () => {
  it("hands the model an abort signal that fires when the fiber is interrupted", async () => {
    let seen: AbortSignal | undefined;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const fake = makeFakeAiSdkModel({
      generate: (options) => {
        seen = options.abortSignal;
        started();
        return new Promise(() => {});
      },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const llm = yield* LLMService;
        const fiber = yield* Effect.fork(llm.complete({ messages: [{ role: "user", content: "x" }] }));
        yield* Effect.promise(() => startedP);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layerFor(fake.model))),
    );
    expect(seen?.aborted).toBe(true);
  });

  it("completes structured output through doGenerate", async () => {
    const { Schema } = await import("effect");
    const fake = makeFakeAiSdkModel({ generate: { content: [{ type: "text", text: '{"n":3}' }], usage: { inputTokens: 5, outputTokens: 2 } } });
    const out = await run(fake.model, (llm) =>
      llm.completeStructured({ messages: [{ role: "user", content: "give n" }], outputSchema: Schema.Struct({ n: Schema.Number }) }),
    );
    expect(out).toEqual({ n: 3 });
  });
});
