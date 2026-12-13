// Run: bun run repo test packages/llm-provider/tests/fallback-chain.test.ts
import { describe, it, expect } from "bun:test";
import { Chunk, Effect, Layer, Schema, Stream } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import {
  DEFAULT_CAPABILITIES,
  LLMContextOverflowError,
  LLMError,
  LLMParseError,
  LLMProviderFallbackExhaustedError,
  LLMRateLimitError,
  LLMService,
  LLMTimeoutError,
  UnknownProviderError,
  isFallbackEligibleError,
  isQuotaExhaustedError,
  makeCircuitBreaker,
  withProviderFallback,
  type CompletionRequest,
  type CompletionResponse,
  type LLMErrors,
  type ProviderFallbackTarget,
  type ProviderFallbackTransition,
  type StreamEvent,
} from "../src/index.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const sampleRequest: CompletionRequest = {
  messages: [{ role: "user", content: "Hello!" }],
  model: { provider: "anthropic", model: "claude-sonnet-4-6" },
  traceContext: { taskId: "task-fallback-test" },
};

const makeResponse = (content: string, model: string): CompletionResponse => ({
  content,
  stopReason: "end_turn",
  model,
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    estimatedCost: 0.0001,
  },
});

interface MockProviderOptions {
  readonly provider: "anthropic" | "openai" | "gemini" | "ollama" | "custom";
  readonly model: string;
  readonly onComplete?: (req: CompletionRequest) => Effect.Effect<CompletionResponse, LLMErrors>;
  readonly onStream?: (
    req: CompletionRequest,
  ) => Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
  readonly onCompleteStructured?: (
    req: CompletionRequest,
  ) => Effect.Effect<unknown, LLMErrors>;
}

const makeMockTarget = (
  opts: MockProviderOptions,
): {
  readonly target: ProviderFallbackTarget;
  readonly calls: CompletionRequest[];
} => {
  const calls: CompletionRequest[] = [];
  const service = LLMService.of({
    complete: (req) => {
      calls.push(req);
      return opts.onComplete
        ? opts.onComplete(req)
        : Effect.succeed(makeResponse(`ok:${opts.provider}:${opts.model}`, opts.model));
    },
    stream: (req) => {
      calls.push(req);
      if (opts.onStream) return opts.onStream(req);
      return Effect.succeed(
        Stream.fromIterable<StreamEvent>([
          { type: "text_delta", text: `stream:${opts.provider}` },
          { type: "content_complete", content: `stream:${opts.provider}` },
        ]),
      );
    },
    completeStructured: (<A>(req: Parameters<LLMService["Type"]["completeStructured"]>[0]) => {
      calls.push(req);
      if (opts.onCompleteStructured) {
        return opts.onCompleteStructured(req).pipe(
          Effect.flatMap((raw) =>
            Schema.decodeUnknown(req.outputSchema)(raw).pipe(
              Effect.mapError(
                (err) =>
                  new LLMParseError({
                    message: String(err),
                    rawOutput: JSON.stringify(raw),
                    expectedSchema: "outputSchema",
                  }),
              ),
            ),
          ),
        ) as Effect.Effect<A, LLMErrors>;
      }
      return Schema.decodeUnknown(req.outputSchema)({
        answer: `${opts.provider}:${opts.model}`,
      }).pipe(
        Effect.mapError(
          (err) =>
            new LLMParseError({
              message: String(err),
              rawOutput: `${opts.provider}:${opts.model}`,
              expectedSchema: "outputSchema",
            }),
        ),
      ) as Effect.Effect<A, LLMErrors>;
    }) as LLMService["Type"]["completeStructured"],
    embed: (texts) => Effect.succeed(texts.map(() => [0.1, 0.2])),
    countTokens: () => Effect.succeed(10),
    getModelConfig: () => Effect.succeed({ provider: opts.provider, model: opts.model }),
    getStructuredOutputCapabilities: () =>
      Effect.succeed({
        nativeJsonMode: true,
        jsonSchemaEnforcement: false,
        prefillSupport: false,
        grammarConstraints: false,
      }),
    capabilities: () => Effect.succeed(DEFAULT_CAPABILITIES),
  });

  return {
    target: {
      provider: opts.provider,
      model: opts.model,
      service,
    },
    calls,
  };
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("withProviderFallback", () => {
  it("should use primary and skip fallbacks when primary succeeds", async () => {
    const primary = makeMockTarget({ provider: "anthropic", model: "claude-sonnet-4-6" });
    const backup = makeMockTarget({ provider: "openai", model: "gpt-4o" });
    const transitions: ProviderFallbackTransition[] = [];

    const layer = withProviderFallback([primary.target, backup.target], {
      onFallback: (t) => {
        transitions.push(t);
      },
    });

    const res = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(res.content).toBe("ok:anthropic:claude-sonnet-4-6");
    expect(primary.calls).toHaveLength(1);
    expect(backup.calls).toHaveLength(0);
    expect(transitions).toHaveLength(0);
  }, 15000);

  it("should fail over on 429 rate limit, quota exhausted, 503 unavailable, network, timeout, and circuit-breaker open", async () => {
    const eligibleErrors: ReadonlyArray<{ readonly label: string; readonly error: LLMErrors; readonly expectedReason: string }> = [
      {
        label: "429 rate limit",
        error: new LLMRateLimitError({
          message: "Rate limit exceeded",
          provider: "anthropic",
          retryAfterMs: 5_000,
          errorClass: "rate_limit",
          retryable: true,
          status: 429,
        }),
        expectedReason: "rate_limit",
      },
      {
        label: "quota exhausted",
        error: new LLMError({
          message: "Your credit balance is too low to access the Anthropic API.",
          provider: "anthropic",
          errorClass: "quota",
          retryable: false,
          status: 400,
        }),
        expectedReason: "quota_exhausted",
      },
      {
        label: "503 service unavailable",
        error: new LLMError({
          message: "Service Unavailable",
          provider: "anthropic",
          errorClass: "provider_5xx",
          retryable: true,
          status: 503,
        }),
        expectedReason: "provider_5xx",
      },
      {
        label: "network error",
        error: new LLMError({
          message: "ECONNRESET socket hang up",
          provider: "anthropic",
          errorClass: "network",
          retryable: true,
        }),
        expectedReason: "network",
      },
      {
        label: "timeout",
        error: new LLMTimeoutError({
          message: "Request timed out",
          provider: "anthropic",
          timeoutMs: 30_000,
        }),
        expectedReason: "timeout",
      },
    ];

    for (const { label, error, expectedReason } of eligibleErrors) {
      expect(isFallbackEligibleError(error)).toBe(true);
      const transitions: ProviderFallbackTransition[] = [];
      const primary = makeMockTarget({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        onComplete: () => Effect.fail(error),
      });
      const backup = makeMockTarget({ provider: "openai", model: "gpt-4o" });

      const layer = withProviderFallback([primary.target, backup.target], {
        onFallback: (t) => {
          transitions.push(t);
        },
      });

      const res = await Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete(sampleRequest);
      }).pipe(Effect.provide(layer), Effect.runPromise);

      expect(res.content).toBe("ok:openai:gpt-4o");
      expect(transitions).toHaveLength(1);
      expect(transitions[0]?.reason).toBe(expectedReason);
      expect(transitions[0]?.fromProvider).toBe("anthropic");
      expect(transitions[0]?.toProvider).toBe("openai");
      expect(transitions[0]?.attemptNumber).toBe(1);
      expect(label.length).toBeGreaterThan(0);
    }

    // Circuit breaker OPEN triggers immediate failover
    const breaker = makeCircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000 });
    await Effect.runPromise(
      Effect.either(
        breaker.protect(
          Effect.fail(new LLMError({ message: "upstream 503", provider: "anthropic", errorClass: "provider_5xx", retryable: true, status: 503 })),
        ),
      ),
    );
    expect(breaker.state()).toBe("open");

    const cbTransitions: ProviderFallbackTransition[] = [];
    const primaryCb = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => breaker.protect(Effect.succeed(makeResponse("never", "claude-sonnet-4-6"))),
    });
    const backupCb = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const cbRes = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(
        withProviderFallback([primaryCb.target, backupCb.target], {
          onFallback: (t) => {
            cbTransitions.push(t);
          },
        }),
      ),
      Effect.runPromise,
    );

    expect(cbRes.content).toBe("ok:openai:gpt-4o");
    expect(cbTransitions[0]?.reason).toBe("circuit_breaker_open");
  }, 15000);

  it("should NOT mask non-retryable auth, validation, model-not-found, or overflow errors by default", async () => {
    const nonEligibleErrors: ReadonlyArray<LLMErrors> = [
      new LLMError({
        message: "Invalid API key",
        provider: "anthropic",
        errorClass: "auth",
        retryable: false,
        status: 401,
      }),
      new LLMError({
        message: "Bad request: temperature must be <= 2",
        provider: "anthropic",
        errorClass: "invalid_param",
        retryable: false,
        status: 400,
      }),
      new LLMError({
        message: "invalid schema for function",
        provider: "anthropic",
        errorClass: "tool_schema_invalid",
        retryable: false,
        status: 400,
      }),
      new LLMError({
        message: "Model not found",
        provider: "anthropic",
        errorClass: "model_not_found",
        retryable: false,
        status: 404,
      }),
      new LLMContextOverflowError({
        message: "prompt is too long: 210000 tokens > 200000 maximum",
        tokenCount: 210_000,
        maxTokens: 200_000,
        errorClass: "context_overflow",
        retryable: false,
        status: 400,
      }),
      new LLMParseError({
        message: "Schema validation failed",
        rawOutput: "not json",
        expectedSchema: "{ answer: string }",
      }),
    ];

    for (const err of nonEligibleErrors) {
      expect(isFallbackEligibleError(err)).toBe(false);
      const primary = makeMockTarget({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        onComplete: () => Effect.fail(err),
      });
      const backup = makeMockTarget({ provider: "openai", model: "gpt-4o" });

      const failed = await Effect.gen(function* () {
        const llm = yield* LLMService;
        return yield* llm.complete(sampleRequest);
      }).pipe(
        Effect.provide(withProviderFallback([primary.target, backup.target])),
        Effect.flip,
        Effect.runPromise,
      );

      expect(failed).toBe(err);
      expect(backup.calls).toHaveLength(0);
    }
  }, 15000);

  it("should honor failoverOnAuth and failoverOnAllErrors configuration options", async () => {
    const authErr = new LLMError({
      message: "Unauthorized",
      provider: "anthropic",
      errorClass: "auth",
      retryable: false,
      status: 401,
    });
    const badParamErr = new LLMError({
      message: "Bad parameter",
      provider: "anthropic",
      errorClass: "invalid_param",
      retryable: false,
      status: 400,
    });

    // failoverOnAuth: fails over on 401
    const primary1 = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(authErr),
    });
    const backup1 = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const resAuth = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(
        withProviderFallback([primary1.target, backup1.target], { failoverOnAuth: true }),
      ),
      Effect.runPromise,
    );
    expect(resAuth.content).toBe("ok:openai:gpt-4o");

    // failoverOnAuth still does NOT mask 400 invalid_param
    const primary2 = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(badParamErr),
    });
    const backup2 = makeMockTarget({ provider: "openai", model: "gpt-4o" });
    const errParam = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(
        withProviderFallback([primary2.target, backup2.target], { failoverOnAuth: true }),
      ),
      Effect.flip,
      Effect.runPromise,
    );
    expect(errParam).toBe(badParamErr);
    expect(backup2.calls).toHaveLength(0);

    // failoverOnAllErrors fails over even on 400
    const backup3 = makeMockTarget({ provider: "openai", model: "gpt-4o" });
    const resAll = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(
        withProviderFallback([primary2.target, backup3.target], { failoverOnAllErrors: true }),
      ),
      Effect.runPromise,
    );
    expect(resAll.content).toBe("ok:openai:gpt-4o");
  }, 15000);

  it("should rewrite request.model to the fallback entry's model (or strip cross-provider model)", async () => {
    const rateLimit = new LLMRateLimitError({
      message: "429",
      provider: "anthropic",
      retryAfterMs: 1_000,
      errorClass: "rate_limit",
      retryable: true,
      status: 429,
    });

    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(rateLimit),
    });
    const backupWithModel = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(withProviderFallback([primary.target, backupWithModel.target])),
      Effect.runPromise,
    );

    expect(backupWithModel.calls[0]?.model).toEqual({
      provider: "openai",
      model: "gpt-4o",
    });

    // When fallback entry has NO explicit model, cross-provider request.model is stripped
    const backupNoModelCalls: CompletionRequest[] = [];
    const backupNoModelTarget: ProviderFallbackTarget = {
      provider: "openai",
      service: LLMService.of({
        ...backupWithModel.target.service!,
        complete: (req) => {
          backupNoModelCalls.push(req);
          return Effect.succeed(makeResponse("ok:openai-default", "gpt-4o-mini"));
        },
      }),
    };

    await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(withProviderFallback([primary.target, backupNoModelTarget])),
      Effect.runPromise,
    );

    expect(backupNoModelCalls[0]?.model).toBeUndefined();
  }, 15000);

  it("should fail over stream() before first content token (both outer Effect and inner Stream errors)", async () => {
    const rateLimit = new LLMRateLimitError({
      message: "429 rate limit",
      provider: "anthropic",
      retryAfterMs: 1_000,
      errorClass: "rate_limit",
      retryable: true,
      status: 429,
    });

    // Case 1: outer Effect fails before returning a Stream
    const primaryOuter = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onStream: () => Effect.fail(rateLimit),
    });
    const backup1 = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const events1 = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream(sampleRequest);
      return Chunk.toReadonlyArray(yield* Stream.runCollect(stream));
    }).pipe(
      Effect.provide(withProviderFallback([primaryOuter.target, backup1.target])),
      Effect.runPromise,
    );
    expect(events1.map((e) => e.type)).toEqual(["text_delta", "content_complete"]);
    expect(events1[0]?.type === "text_delta" ? events1[0].text : "").toBe("stream:openai");

    // Case 2: inner Stream fails before emitting any content token (even after empty delta)
    const primaryInner = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onStream: () =>
        Effect.succeed(
          Stream.concat(
            Stream.make<StreamEvent>({ type: "text_delta", text: "" }),
            Stream.fail(rateLimit),
          ),
        ),
    });
    const backup2 = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const events2 = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream(sampleRequest);
      return Chunk.toReadonlyArray(yield* Stream.runCollect(stream));
    }).pipe(
      Effect.provide(withProviderFallback([primaryInner.target, backup2.target])),
      Effect.runPromise,
    );
    expect(events2.some((e) => e.type === "text_delta" && e.text === "stream:openai")).toBe(true);
  }, 15000);

  it("should NEVER fail over stream() after a content token has been emitted (no mid-stream corruption)", async () => {
    const midStreamErr = new LLMError({
      message: "503 upstream reset mid-stream",
      provider: "anthropic",
      errorClass: "provider_5xx",
      retryable: true,
      status: 503,
    });

    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onStream: () =>
        Effect.succeed(
          Stream.concat(
            Stream.make<StreamEvent>({ type: "text_delta", text: "Partial answer..." }),
            Stream.fail(midStreamErr),
          ),
        ),
    });
    const backup = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const seen: StreamEvent[] = [];
    const failed = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const stream = yield* llm.stream(sampleRequest);
      return yield* Stream.runForEach(stream, (ev) =>
        Effect.sync(() => {
          seen.push(ev);
        }),
      );
    }).pipe(
      Effect.provide(withProviderFallback([primary.target, backup.target])),
      Effect.flip,
      Effect.runPromise,
    );

    expect(failed).toBe(midStreamErr);
    expect(seen).toEqual([{ type: "text_delta", text: "Partial answer..." }]);
    expect(backup.calls).toHaveLength(0);
  }, 15000);

  it("should fail over completeStructured() on eligible provider errors", async () => {
    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onCompleteStructured: () =>
        Effect.fail(
          new LLMTimeoutError({
            message: "Timed out",
            provider: "anthropic",
            timeoutMs: 10_000,
          }),
        ),
    });
    const backup = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const res = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.completeStructured({
        ...sampleRequest,
        outputSchema: Schema.Struct({ answer: Schema.String }),
      });
    }).pipe(
      Effect.provide(withProviderFallback([primary.target, backup.target])),
      Effect.runPromise,
    );

    expect(res).toEqual({ answer: "openai:gpt-4o" });
  }, 15000);

  it("should emit ProviderFallbackActivated events to EventBus on complete(), stream(), and completeStructured()", async () => {
    const quotaErr = new LLMError({
      message: "insufficient_quota: You exceeded your current quota",
      provider: "anthropic",
      errorClass: "quota",
      retryable: false,
      status: 429,
    });
    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(quotaErr),
      onStream: () => Effect.succeed(Stream.fail(quotaErr)),
      onCompleteStructured: () => Effect.fail(quotaErr),
    });
    const backup = makeMockTarget({ provider: "openai", model: "gpt-4o" });

    const busLayer = EventBusLive;
    const llmLayer = withProviderFallback([primary.target, backup.target]).pipe(
      Layer.provide(busLayer),
    );
    const fullLayer = Layer.mergeAll(busLayer, llmLayer);

    const published: AgentEvent[] = [];
    await Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) =>
        Effect.sync(() => {
          if (ev._tag === "ProviderFallbackActivated") published.push(ev);
        }),
      );
      const llm = yield* LLMService;

      yield* llm.complete(sampleRequest);
      const s = yield* llm.stream(sampleRequest);
      yield* Stream.runDrain(s);
      yield* llm.completeStructured({
        ...sampleRequest,
        outputSchema: Schema.Struct({ answer: Schema.String }),
      });
    }).pipe(Effect.provide(fullLayer), Effect.runPromise);

    expect(published).toHaveLength(3);
    for (const ev of published) {
      expect(ev._tag).toBe("ProviderFallbackActivated");
      if (ev._tag === "ProviderFallbackActivated") {
        expect(ev.taskId).toBe("task-fallback-test");
        expect(ev.fromProvider).toBe("anthropic");
        expect(ev.toProvider).toBe("openai");
        expect(ev.reason).toBe("quota_exhausted");
        expect(ev.attemptNumber).toBe(1);
      }
    }
  }, 15000);

  it("should return typed LLMProviderFallbackExhaustedError with quotaExhausted=true when all providers exhaust quota", async () => {
    const quotaA = new LLMError({
      message: "Your credit balance is too low",
      provider: "anthropic",
      errorClass: "quota",
      retryable: false,
      status: 400,
    });
    const quotaB = new LLMRateLimitError({
      message: "You exceeded your current quota",
      provider: "openai",
      retryAfterMs: 60_000,
      errorClass: "quota",
      retryable: false,
      status: 429,
    });

    expect(isQuotaExhaustedError(quotaA)).toBe(true);
    expect(isQuotaExhaustedError(quotaB)).toBe(true);

    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(quotaA),
    });
    const backup = makeMockTarget({
      provider: "openai",
      model: "gpt-4o",
      onComplete: () => Effect.fail(quotaB),
    });

    const err = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(withProviderFallback([primary.target, backup.target])),
      Effect.flip,
      Effect.runPromise,
    );

    expect(err._tag).toBe("LLMProviderFallbackExhaustedError");
    expect(err).toBeInstanceOf(LLMProviderFallbackExhaustedError);
    if (err._tag === "LLMProviderFallbackExhaustedError") {
      expect(err.quotaExhausted).toBe(true);
      expect(err.quotaExhaustedProviders).toEqual(["anthropic", "openai"]);
      expect(err.errorClass).toBe("quota");
      expect(err.retryable).toBe(false);
      expect(err.attempts).toHaveLength(2);
      expect(err.attempts[0]?.provider).toBe("anthropic");
      expect(err.attempts[1]?.provider).toBe("openai");
      expect(err.lastError).toBe(quotaB);
      expect(isQuotaExhaustedError(err)).toBe(true);
    }
  }, 15000);

  it("should set quotaExhausted=false and preserve partial quotaExhaustedProviders + retryAfterMs on mixed exhaustion", async () => {
    const quotaA = new LLMError({
      message: "Your credit balance is too low",
      provider: "anthropic",
      errorClass: "quota",
      retryable: false,
      status: 400,
    });
    const rateB = new LLMRateLimitError({
      message: "Rate limit exceeded",
      provider: "openai",
      retryAfterMs: 12_000,
      errorClass: "rate_limit",
      retryable: true,
      status: 429,
    });

    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(quotaA),
    });
    const backup = makeMockTarget({
      provider: "openai",
      model: "gpt-4o",
      onComplete: () => Effect.fail(rateB),
    });

    const err = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(withProviderFallback([primary.target, backup.target])),
      Effect.flip,
      Effect.runPromise,
    );

    expect(err._tag).toBe("LLMProviderFallbackExhaustedError");
    if (err._tag === "LLMProviderFallbackExhaustedError") {
      expect(err.quotaExhausted).toBe(false);
      expect(err.quotaExhaustedProviders).toEqual(["anthropic"]);
      expect(err.retryAfterMs).toBe(12_000);
      expect(err.attempts).toHaveLength(2);
    }
  }, 15000);

  it("should fail layer build with UnknownProviderError on empty chain or unknown provider name", async () => {
    const emptyErr = await Effect.gen(function* () {
      return yield* LLMService;
    }).pipe(
      Effect.provide(withProviderFallback([])),
      Effect.flip,
      Effect.runPromise,
    );
    expect(emptyErr).toBeInstanceOf(UnknownProviderError);

    const typoErr = await Effect.gen(function* () {
      return yield* LLMService;
    }).pipe(
      Effect.provide(withProviderFallback([{ provider: "anthroipc" }])),
      Effect.flip,
      Effect.runPromise,
    );
    expect(typoErr).toBeInstanceOf(UnknownProviderError);
  }, 15000);

  it("should cascade through a 3-provider chain and support same-provider model fallback", async () => {
    const rateLimit = new LLMRateLimitError({
      message: "429",
      provider: "anthropic",
      retryAfterMs: 1_000,
      errorClass: "rate_limit",
      retryable: true,
      status: 429,
    });
    const unavailable = new LLMError({
      message: "503",
      provider: "anthropic",
      errorClass: "provider_5xx",
      retryable: true,
      status: 503,
    });

    const p1 = makeMockTarget({
      provider: "anthropic",
      model: "claude-opus-4-8",
      onComplete: () => Effect.fail(rateLimit),
    });
    const p2 = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () => Effect.fail(unavailable),
    });
    const p3 = makeMockTarget({
      provider: "openai",
      model: "gpt-4o",
    });

    const transitions: ProviderFallbackTransition[] = [];
    const res = await Effect.gen(function* () {
      const llm = yield* LLMService;
      return yield* llm.complete(sampleRequest);
    }).pipe(
      Effect.provide(
        withProviderFallback([p1.target, p2.target, p3.target], {
          onFallback: (t) => {
            transitions.push(t);
          },
        }),
      ),
      Effect.runPromise,
    );

    expect(res.content).toBe("ok:openai:gpt-4o");
    expect(p2.calls[0]?.model).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    expect(p3.calls[0]?.model).toEqual({
      provider: "openai",
      model: "gpt-4o",
    });
    expect(transitions).toEqual([
      {
        fromProvider: "anthropic",
        fromModel: "claude-opus-4-8",
        toProvider: "anthropic",
        toModel: "claude-sonnet-4-6",
        reason: "rate_limit",
        attemptNumber: 1,
        quotaExhausted: false,
      },
      {
        fromProvider: "anthropic",
        fromModel: "claude-sonnet-4-6",
        toProvider: "openai",
        toModel: "gpt-4o",
        reason: "provider_5xx",
        attemptNumber: 2,
        quotaExhausted: false,
      },
    ]);
  }, 15000);

  it("should resolve declarative test targets and support embed() failover", async () => {
    const primary = makeMockTarget({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      onComplete: () =>
        Effect.fail(
          new LLMTimeoutError({
            message: "timed out",
            provider: "anthropic",
            timeoutMs: 5_000,
          }),
        ),
    });
    const failingEmbedPrimary: ProviderFallbackTarget = {
      ...primary.target,
      service: LLMService.of({
        ...primary.target.service!,
        embed: () =>
          Effect.fail(
            new LLMError({
              message: "503",
              provider: "anthropic",
              errorClass: "provider_5xx",
              retryable: true,
              status: 503,
            }),
          ),
      }),
    };

    const layer = withProviderFallback([
      failingEmbedPrimary,
      {
        provider: "test",
        model: "test-backup",
        testScenario: [{ text: "hello from declarative test backup" }],
      },
    ]);

    const { completion, vectors, caps } = await Effect.gen(function* () {
      const llm = yield* LLMService;
      const completion = yield* llm.complete(sampleRequest);
      const vectors = yield* llm.embed(["hello"]);
      const caps = yield* llm.capabilities();
      return { completion, vectors, caps };
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(completion.content).toBe("hello from declarative test backup");
    expect(vectors).toHaveLength(1);
    expect(caps).toEqual(DEFAULT_CAPABILITIES);
  }, 15000);
});
