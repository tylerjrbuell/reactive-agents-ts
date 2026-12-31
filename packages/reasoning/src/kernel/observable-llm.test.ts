import { describe, it, expect } from "bun:test";
import { Context, Effect, Layer, Ref, Stream } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import type { CompletionRequest, CompletionResponse, ModelConfig, StreamEvent } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { makeObservableLLM } from "./observable-llm.js";

// Co-located here (vs the existing tests/kernel/observable-llm.test.ts) because
// authority bounds restrict edits to packages/reasoning/src/kernel/**. Same
// stub-LLM + EventBus capture pattern as the sibling suite.

const cannedStreamEvents: readonly StreamEvent[] = [
  { type: "text_delta", text: "hi" },
  { type: "content_complete", content: "hi" },
  {
    type: "usage",
    usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5, estimatedCost: 0 },
  },
];

// A stream whose usage event carries Anthropic prompt-cache stats, mirroring
// what anthropic.ts emits when cache_read/cache_creation come back from the API.
const cachedStreamEvents: readonly StreamEvent[] = [
  { type: "text_delta", text: "hi" },
  { type: "content_complete", content: "hi" },
  {
    type: "usage",
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      estimatedCost: 0,
      cacheReadInputTokens: 3215,
      cacheCreationInputTokens: 1090,
    },
  },
];

// A stream whose usage event carries the provider-resolved context window —
// what local.ts emits so the chokepoint can drive the ContextPressure gauge off
// the exact num_ctx the provider received (honors user numCtx overrides).
const windowedStreamEvents: readonly StreamEvent[] = [
  { type: "text_delta", text: "hi" },
  { type: "content_complete", content: "hi" },
  {
    type: "usage",
    usage: { inputTokens: 2304, outputTokens: 12, totalTokens: 2316, estimatedCost: 0 },
    resolvedParams: { contextWindow: 32_768 },
  },
];

const makeInnerLLM = (events: readonly StreamEvent[]) =>
  Layer.succeed(LLMService, {
    complete: () =>
      Effect.succeed({
        content: "ok",
        stopReason: "end_turn",
        usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5, estimatedCost: 0 },
        model: "test-model",
      } as CompletionResponse),
    stream: () => Effect.succeed(Stream.fromIterable(events) as any),
    completeStructured: () => Effect.succeed({ ok: true }) as any,
    embed: () => Effect.succeed([]),
    countTokens: () => Effect.succeed(0),
    getModelConfig: () => Effect.succeed({} as any),
    getStructuredOutputCapabilities: () => Effect.succeed({} as any),
    capabilities: () => Effect.succeed({} as any),
  } as any);

const innerLLM = makeInnerLLM(cannedStreamEvents);

const captureStreamWith = (inner: ReturnType<typeof makeInnerLLM>) => (request: CompletionRequest) =>
  Effect.gen(function* () {
    const sink = yield* Ref.make<AgentEvent[]>([]);
    const bus = yield* EventBus;
    yield* bus.on("LLMExchangeEmitted", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
    const llm = yield* LLMService;
    const stream = yield* llm.stream(request);
    yield* Stream.runCollect(stream);
    return yield* Ref.get(sink);
  }).pipe(
    Effect.provide(Layer.merge(makeObservableLLM().pipe(Layer.provide(inner)), EventBusLive)),
  );

const captureStream = (request: CompletionRequest) =>
  Effect.gen(function* () {
    const sink = yield* Ref.make<AgentEvent[]>([]);
    const bus = yield* EventBus;
    yield* bus.on("LLMExchangeEmitted", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
    const llm = yield* LLMService;
    const stream = yield* llm.stream(request);
    yield* Stream.runCollect(stream);
    return yield* Ref.get(sink);
  }).pipe(
    Effect.provide(Layer.merge(makeObservableLLM().pipe(Layer.provide(innerLLM)), EventBusLive)),
  );

describe("makeObservableLLM — trace correlation via request.traceContext", () => {
  it("keys LLMExchange to the real taskId/iteration when request.traceContext is present", async () => {
    const captured = await Effect.runPromise(
      captureStream({
        messages: [{ role: "user", content: "say hi" } as any],
        systemPrompt: "You are a test agent.",
        maxTokens: 64,
        temperature: 0.1,
        traceContext: { taskId: "run-XYZ", iteration: 3 },
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(1);
    const ev = captured[0]! as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
    expect(ev._tag).toBe("LLMExchangeEmitted");
    expect(ev.requestKind).toBe("stream");
    // The fix: trace event must carry the real run correlation, not the placeholder.
    expect(ev.taskId).toBe("run-XYZ");
    expect(ev.iteration).toBe(3);
  }, 15000);

  it("falls back to placeholder taskId/iteration when request has no traceContext (back-compat for non-kernel call sites)", async () => {
    const captured = await Effect.runPromise(
      captureStream({
        messages: [{ role: "user", content: "say hi" } as any],
        systemPrompt: "You are a test agent.",
        maxTokens: 64,
        temperature: 0.1,
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(1);
    const ev = captured[0]! as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
    expect(ev.taskId).toBe("llm-direct");
    expect(ev.iteration).toBe(0);
  }, 15000);
});

// Capture ContextPressure events off the bus for a given inner LLM + request.
const captureContextPressureWith =
  (inner: ReturnType<typeof makeInnerLLM>, opts?: { readonly userNumCtx?: number }) =>
  (request: CompletionRequest) =>
    Effect.gen(function* () {
      const sink = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.on("ContextPressure", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
      const llm = yield* LLMService;
      const stream = yield* llm.stream(request);
      yield* Stream.runCollect(stream);
      return yield* Ref.get(sink);
    }).pipe(
      Effect.provide(Layer.merge(makeObservableLLM(opts).pipe(Layer.provide(inner)), EventBusLive)),
    );

describe("makeObservableLLM — uniform ContextPressure chokepoint", () => {
  it("emits ContextPressure when traceContext + inputTokens + resolvedParams.contextWindow are present", async () => {
    const captured = await Effect.runPromise(
      captureContextPressureWith(makeInnerLLM(windowedStreamEvents))({
        messages: [{ role: "user", content: "say hi" } as any],
        systemPrompt: "You are a test agent.",
        maxTokens: 64,
        temperature: 0.1,
        traceContext: { taskId: "run-CP", iteration: 1 },
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(1);
    const cp = captured[0]! as Extract<AgentEvent, { _tag: "ContextPressure" }>;
    expect(cp._tag).toBe("ContextPressure");
    expect(cp.taskId).toBe("run-CP");
    expect(cp.tokensUsed).toBe(2304);
    expect(cp.tokensAvailable).toBe(30_464); // 32768 - 2304
    expect(cp.utilizationPct).toBeCloseTo(7.03, 1);
    expect(cp.level).toBe("low");
  }, 15000);

  it("emits NO ContextPressure when traceContext is absent (filters aux/non-correlated calls)", async () => {
    const captured = await Effect.runPromise(
      captureContextPressureWith(makeInnerLLM(windowedStreamEvents))({
        messages: [{ role: "user", content: "say hi" } as any],
        systemPrompt: "You are a test agent.",
        maxTokens: 64,
        temperature: 0.1,
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(0);
  }, 15000);

  it("emits NO ContextPressure when resolvedParams.contextWindow is absent (no assumed-max fallback)", async () => {
    const captured = await Effect.runPromise(
      captureContextPressureWith(makeInnerLLM(cannedStreamEvents))({
        messages: [{ role: "user", content: "say hi" } as any],
        systemPrompt: "You are a test agent.",
        maxTokens: 64,
        temperature: 0.1,
        traceContext: { taskId: "run-NOWIN", iteration: 1 },
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(0);
  }, 15000);
});

// Hosted-provider capability fallback: inner reports its provider via getModelConfig.
const hostedInner = (provider: ModelConfig["provider"], events: readonly StreamEvent[]) =>
  Layer.map(makeInnerLLM(events), (ctx) =>
    Context.make(LLMService, {
      ...Context.get(ctx, LLMService),
      getModelConfig: () => Effect.succeed({ provider, model: "stub" }),
    }),
  );

const cpRequest = (model: string): CompletionRequest => ({
  messages: [{ role: "user", content: "say hi" }],
  systemPrompt: "You are a test agent.",
  maxTokens: 64,
  temperature: 0.1,
  model,
  traceContext: { taskId: "run-HOSTED", iteration: 1 },
});

const usageOnlyEvents = (windowed: boolean): readonly StreamEvent[] => [
  { type: "text_delta", text: "hi" },
  { type: "content_complete", content: "hi" },
  {
    type: "usage",
    usage: { inputTokens: 1000, outputTokens: 5, totalTokens: 1005, estimatedCost: 0 },
    ...(windowed ? { resolvedParams: { contextWindow: 8_192 } } : {}),
  },
];

describe("makeObservableLLM — ContextPressure capability fallback (hosted providers)", () => {
  it("falls back to the capability row window for a known hosted model", async () => {
    const { resolveCapability } = await import("@reactive-agents/llm-provider");
    const cap = resolveCapability("openai", "gpt-4o-mini");
    expect(cap.source).not.toBe("fallback");
    const captured = await Effect.runPromise(
      captureContextPressureWith(hostedInner("openai", usageOnlyEvents(false)))(cpRequest("gpt-4o-mini")),
    );
    expect(captured.length).toBe(1);
    const cp = captured[0]! as Extract<AgentEvent, { _tag: "ContextPressure" }>;
    expect(cp.tokensUsed).toBe(1000);
    expect(cp.tokensAvailable).toBe(cap.maxContextTokens - 1000);
    expect(cp.windowSource).toBe("capability");
  }, 15000);

  // Trace 3861uq522ty49-cont-2f040d6c: a hosted model with no capability row
  // left the gauge at "no reading yet" for the whole run. It now publishes on
  // the fallback window, marked "estimated" so it renders as unconfirmed.
  it("a model with no capability row publishes on the fallback window, windowSource estimated", async () => {
    const { _resetProbedRegistryForTesting, resolveCapability } = await import("@reactive-agents/llm-provider");
    _resetProbedRegistryForTesting();
    const cap = resolveCapability("openai", "zz-unknown-model-xyz");
    expect(cap.source).toBe("fallback");
    const captured = await Effect.runPromise(
      captureContextPressureWith(hostedInner("openai", usageOnlyEvents(false)))(
        cpRequest("zz-unknown-model-xyz"),
      ),
    );
    expect(captured.length).toBe(1);
    const cp = captured[0]! as Extract<AgentEvent, { _tag: "ContextPressure" }>;
    expect(cp.windowSource).toBe("estimated");
    expect(cp.tokensAvailable).toBe(cap.maxContextTokens - 1000);
  }, 15000);

  it("per-agent userNumCtx gives a fallback model id the agent's window (no registry row)", async () => {
    const { _resetProbedRegistryForTesting, resolveCapability } = await import("@reactive-agents/llm-provider");
    _resetProbedRegistryForTesting();
    expect(resolveCapability("openai", "zz-unknown-model-xyz").source).toBe("fallback");
    const captured = await Effect.runPromise(
      captureContextPressureWith(hostedInner("openai", usageOnlyEvents(false)), { userNumCtx: 8000 })(
        cpRequest("zz-unknown-model-xyz"),
      ),
    );
    expect(captured.length).toBe(1);
    const cp = captured[0]! as Extract<AgentEvent, { _tag: "ContextPressure" }>;
    expect(cp.tokensAvailable).toBe(8000 - 1000);
    expect(cp.windowSource).toBe("declared");
    // Per call only: the process-wide registry still resolves the fallback.
    expect(resolveCapability("openai", "zz-unknown-model-xyz").source).toBe("fallback");
  }, 15000);

  it("provider-set window wins over the capability row", async () => {
    const captured = await Effect.runPromise(
      captureContextPressureWith(hostedInner("openai", usageOnlyEvents(true)))(cpRequest("gpt-4o-mini")),
    );
    const cp = captured[0]! as Extract<AgentEvent, { _tag: "ContextPressure" }>;
    expect(cp.tokensAvailable).toBe(8_192 - 1000);
    expect(cp.windowSource).toBe("provider");
  }, 15000);

  it("Ollama without a provider-set window stays silent (no table fallback)", async () => {
    const captured = await Effect.runPromise(
      captureContextPressureWith(hostedInner("ollama", usageOnlyEvents(false)))(cpRequest("gpt-4o-mini")),
    );
    expect(captured.length).toBe(0);
  }, 15000);
});

// Inner LLM whose complete() returns a CompletionResponse carrying resolvedParams
// — mirrors the plan-execute reflect/analysis path (runCritiquePass → complete()).
const windowedCompleteLLM = Layer.succeed(LLMService, {
  complete: () =>
    Effect.succeed({
      content: "ok",
      stopReason: "end_turn",
      usage: { inputTokens: 2304, outputTokens: 12, totalTokens: 2316, estimatedCost: 0 },
      model: "test-model",
      resolvedParams: { contextWindow: 32_768 },
    } as CompletionResponse),
  stream: () => Effect.succeed(Stream.fromIterable(cannedStreamEvents) as any),
  completeStructured: () => Effect.succeed({ ok: true }) as any,
  embed: () => Effect.succeed([]),
  countTokens: () => Effect.succeed(0),
  getModelConfig: () => Effect.succeed({} as any),
  getStructuredOutputCapabilities: () => Effect.succeed({} as any),
  capabilities: () => Effect.succeed({} as any),
} as any);

describe("makeObservableLLM — ContextPressure on the complete() path (plan-execute reflect/analysis)", () => {
  it("emits ContextPressure from complete() when traceContext + resolvedParams.contextWindow present", async () => {
    const captured = await Effect.runPromise(
      Effect.gen(function* () {
        const sink = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.on("ContextPressure", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
        const llm = yield* LLMService;
        yield* llm.complete({
          messages: [{ role: "user", content: "critique this" } as any],
          systemPrompt: "judge",
          maxTokens: 256,
          temperature: 0.3,
          traceContext: { taskId: "run-REFLECT", iteration: 2 },
        } satisfies CompletionRequest);
        return yield* Ref.get(sink);
      }).pipe(
        Effect.provide(Layer.merge(makeObservableLLM().pipe(Layer.provide(windowedCompleteLLM)), EventBusLive)),
      ),
    );

    expect(captured.length).toBe(1);
    const cp = captured[0]! as Extract<AgentEvent, { _tag: "ContextPressure" }>;
    expect(cp._tag).toBe("ContextPressure");
    expect(cp.taskId).toBe("run-REFLECT");
    expect(cp.tokensUsed).toBe(2304);
    expect(cp.tokensAvailable).toBe(30_464);
    expect(cp.level).toBe("low");
  }, 15000);
});

// Shared exchange-capture helper: builds the observable layer over a stub
// LLMService carrying `cachedStreamEvents`, runs one stream() consumption, and
// returns the single captured LLMExchangeEmitted. Both the pre-existing
// cache-usage test and the new hash-stamping tests below use this — no
// per-test layer-setup duplication.
const captureExchange = async (opts: {
  readonly systemPrompt: string;
  readonly tools: readonly { readonly name: string }[];
}) => {
  const captured = await Effect.runPromise(
    captureStreamWith(makeInnerLLM(cachedStreamEvents))({
      messages: [{ role: "user", content: "say hi" } as any],
      systemPrompt: opts.systemPrompt,
      tools: opts.tools as any,
      maxTokens: 64,
      temperature: 0.1,
      traceContext: { taskId: "run-CACHE", iteration: 2 },
    } satisfies CompletionRequest),
  );
  expect(captured.length).toBe(1);
  return captured[0]! as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
};

describe("makeObservableLLM — streamed prompt-cache stats", () => {
  it("surfaces cacheReadInputTokens/cacheCreationInputTokens from the usage StreamEvent into the emitted exchange", async () => {
    const ev = await captureExchange({
      systemPrompt: "You are a test agent.",
      tools: [],
    });

    expect(ev.requestKind).toBe("stream");
    // The fix: the stream accumulator must copy the cache fields off the usage
    // event so emitForRequest can surface them. Before the fix these are dropped
    // and both assertions fail (undefined).
    expect(ev.response.cacheReadTokensIn).toBe(3215);
    expect(ev.response.cacheCreationTokensIn).toBe(1090);
  }, 15000);
});

describe("makeObservableLLM — cache explainability hashes (W2)", () => {
  it("stamps promptPrefixHash and toolSurfaceHash on the emitted exchange", async () => {
    const exchange = await captureExchange({
      systemPrompt: "you are a test agent",
      tools: [{ name: "file-read" }, { name: "file-write" }],
    });

    expect(exchange.promptPrefixHash).toMatch(/^[0-9a-f]{16}$/);
    expect(exchange.toolSurfaceHash).toMatch(/^[0-9a-f]{16}$/);
  }, 15000);

  it("changes toolSurfaceHash when the wire tool order changes", async () => {
    const a = await captureExchange({
      systemPrompt: "s",
      tools: [{ name: "file-read" }, { name: "file-write" }],
    });
    const b = await captureExchange({
      systemPrompt: "s",
      tools: [{ name: "file-write" }, { name: "file-read" }],
    });
    expect(a.toolSurfaceHash).not.toBe(b.toolSurfaceHash);
  }, 15000);
});

describe("makeObservableLLM — cacheReadTokensIn with toolSurfaceChange", () => {
  const captureSurfaceChange = async (cacheReadInputTokens: number | undefined) => {
    const events: readonly StreamEvent[] = [
      { type: "text_delta", text: "hi" },
      { type: "content_complete", content: "hi" },
      {
        type: "usage",
        usage: {
          inputTokens: 1000,
          outputTokens: 20,
          totalTokens: 1020,
          estimatedCost: 0,
          ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
        },
      },
    ];
    const captured = await Effect.runPromise(
      captureStreamWith(makeInnerLLM(events))({
        messages: [{ role: "user", content: "say hi" }],
        systemPrompt: "You are a test agent.",
        tools: [{ name: "web-search", description: "Search the web", inputSchema: { type: "object", properties: {} } }],
        maxTokens: 64,
        temperature: 0.1,
        traceContext: {
          taskId: "run-SURFACE-CACHE",
          iteration: 2,
          toolSurfaceChange: { trigger: "discover-tools", added: ["web-search"] },
        },
      } satisfies CompletionRequest),
    );
    expect(captured.length).toBe(1);
    return captured[0]! as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
  };

  it("preserves positive cacheReadTokensIn alongside toolSurfaceChange", async () => {
    const ev = await captureSurfaceChange(640);
    expect(ev.toolSurfaceChange).toEqual({ trigger: "discover-tools", added: ["web-search"] });
    expect(ev.response.cacheReadTokensIn).toBe(640);
  }, 15000);

  it("preserves explicit 0 cacheReadTokensIn alongside toolSurfaceChange", async () => {
    const ev = await captureSurfaceChange(0);
    expect(ev.toolSurfaceChange).toEqual({ trigger: "discover-tools", added: ["web-search"] });
    expect(ev.response.cacheReadTokensIn).toBe(0);
    expect("cacheReadTokensIn" in ev.response).toBe(true);
  }, 15000);

  it("leaves cacheReadTokensIn absent when provider omits it on toolSurfaceChange", async () => {
    const ev = await captureSurfaceChange(undefined);
    expect(ev.toolSurfaceChange).toEqual({ trigger: "discover-tools", added: ["web-search"] });
    expect("cacheReadTokensIn" in ev.response).toBe(false);
  }, 15000);
});

describe("makeObservableLLM — structured response.usage on LLMExchangeEmitted", () => {
  it("populates response.usage alongside tokensIn/tokensOut for streamed Ollama-style usage", async () => {
    const ollamaStreamEvents: readonly StreamEvent[] = [
      { type: "text_delta", text: "The answer is 42." },
      { type: "content_complete", content: "The answer is 42." },
      {
        type: "usage",
        usage: {
          inputTokens: 1234,
          outputTokens: 56,
          totalTokens: 1290,
          estimatedCost: 0,
        },
        resolvedParams: { contextWindow: 32_768 },
      },
    ];

    const captured = await Effect.runPromise(
      captureStreamWith(hostedInner("ollama", ollamaStreamEvents))({
        messages: [{ role: "user", content: "what is the answer?" }],
        systemPrompt: "You are a helpful assistant.",
        model: "qwen3:4b",
        maxTokens: 256,
        temperature: 0,
        traceContext: { taskId: "run-OLLAMA-USAGE", iteration: 0 },
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(1);
    const ev = captured[0]! as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
    expect(ev.provider).toBe("ollama");
    expect(ev.model).toBe("qwen3:4b");
    expect(ev.response.tokensIn).toBe(1234);
    expect(ev.response.tokensOut).toBe(56);
    expect(ev.response.usage).toEqual({
      inputTokens: 1234,
      outputTokens: 56,
      totalTokens: 1290,
    });
  }, 15000);

  it("omits response.usage when no numeric token counts are reported", async () => {
    const noUsageEvents: readonly StreamEvent[] = [
      { type: "text_delta", text: "hi" },
      { type: "content_complete", content: "hi" },
    ];

    const captured = await Effect.runPromise(
      captureStreamWith(makeInnerLLM(noUsageEvents))({
        messages: [{ role: "user", content: "say hi" }],
        systemPrompt: "You are a test agent.",
        maxTokens: 64,
        temperature: 0.1,
        traceContext: { taskId: "run-NO-USAGE", iteration: 0 },
      } satisfies CompletionRequest),
    );

    expect(captured.length).toBe(1);
    const ev = captured[0]! as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
    expect(ev.response.tokensIn).toBeUndefined();
    expect(ev.response.tokensOut).toBeUndefined();
    expect("usage" in ev.response).toBe(false);
  }, 15000);
});
