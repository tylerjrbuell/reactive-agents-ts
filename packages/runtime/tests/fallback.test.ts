/**
 * P0-3: `.withFallbacks()` behavioral coverage.
 *
 * The prior suite here was setter-only (asserted `builder.withFallbacks(...)`
 * returned `this`) and pinned a LYING event shape (`reason: "error_threshold:1"`
 * for a threshold that was never honored). Those are replaced by behavioral
 * tests of the real cascade (`cascadeWithTransitions`, which runtime.ts uses)
 * plus compile-error pins that the removed `models` / `errorThreshold` knobs are
 * gone.
 */
import { describe, test, expect } from "bun:test";
import { Effect, Stream } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import {
  DEFAULT_CAPABILITIES,
  LLMError,
  LLMProviderFallbackExhaustedError,
  LLMRateLimitError,
  LLMService,
  findProviderFallbackExhaustedError,
  type AiSdkLanguageModel,
  type CompletionResponse,
  type LLMErrors,
  type StreamEvent,
} from "@reactive-agents/llm-provider";
import { ReactiveAgentBuilder, ReactiveAgents, agentConfigToBuilder } from "../src/index";
import { cascadeWithTransitions } from "../src/llm-fallback-cascade";
import { providerKeyCheckFor } from "../src/engine/provider-key-preflight";
import { peekRecords } from "./_peek";

type Resp = { content: string };
const ok = (content: string): Effect.Effect<Resp, string> => Effect.succeed({ content });
const boom = (): Effect.Effect<Resp, string> => Effect.fail("provider down");

describe("cascadeWithTransitions — real provider cascade", () => {
  test("primary success: fallback never runs, no transitions attached", async () => {
    let fallbackRan = false;
    const eff = cascadeWithTransitions(
      ["anthropic", "openai"],
      ok("primary"),
      [Effect.sync(() => (fallbackRan = true)).pipe(Effect.zipRight(ok("fallback")))],
    );
    const res = await Effect.runPromise(eff);
    expect(res.content).toBe("primary");
    expect(fallbackRan).toBe(false);
    expect((res as { fallbackTransitions?: unknown[] }).fallbackTransitions).toBeUndefined();
  });

  test("primary fails: falls through to the fallback and records the switch", async () => {
    const eff = cascadeWithTransitions(["anthropic", "openai"], boom(), [ok("fallback")]);
    const res = await Effect.runPromise(eff);
    expect(res.content).toBe("fallback");
    // Red-on-cut: if the cascade loop is removed, the primary error propagates
    // and this Promise rejects instead of yielding "fallback".
    // fallbackTransitions is a runtime-only key not declared on the response type
    const transitions = peekRecords(res, "fallbackTransitions");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toEqual({
      fromProvider: "anthropic",
      toProvider: "openai",
      // Honesty pin: the reason is an honest "provider_error" on the FIRST
      // error — NOT a fabricated "error_threshold:N" (the threshold that was
      // never honored is gone).
      reason: "provider_error",
      attemptNumber: 1,
    });
  });

  test("multi-fallback: transitions accumulate in order until one succeeds", async () => {
    const eff = cascadeWithTransitions(
      ["anthropic", "openai", "gemini"],
      boom(),
      [boom(), ok("gemini-result")],
    );
    const res = await Effect.runPromise(eff);
    expect(res.content).toBe("gemini-result");
    const transitions = peekRecords(res, "fallbackTransitions");
    expect(transitions.map((t) => `${t.fromProvider}->${t.toProvider}`)).toEqual([
      "anthropic->openai",
      "openai->gemini",
    ]);
  });

  test("all providers fail: the error propagates", async () => {
    const eff = cascadeWithTransitions(["anthropic", "openai"], boom(), [boom()]);
    const exit = await Effect.runPromise(Effect.either(eff));
    expect(exit._tag).toBe("Left");
  });
});

describe(".withFallbacks() — removed knobs are compile errors (P0-3)", () => {
  test("providers-only config is accepted and stored", () => {
    const builder = new ReactiveAgentBuilder();
    expect(builder.withFallbacks({ providers: ["anthropic", "openai"] })).toBe(builder);
  });

  test("models / errorThreshold no longer exist on the config type", () => {
    const builder = new ReactiveAgentBuilder();
    // @ts-expect-error — `errorThreshold` was removed (never wired).
    builder.withFallbacks({ providers: ["anthropic"], errorThreshold: 3 });
    // @ts-expect-error — `models` (cheaper-model-on-429 chain) was removed.
    builder.withFallbacks({ providers: ["anthropic"], models: ["haiku"] });
  });
});

// ─── Helpers for builder seam tests ───────────────────────────────────────────

const makeAiSdkQuotaFailureModel = (modelId: string, onCall: () => void): AiSdkLanguageModel => ({
  specificationVersion: "v3",
  provider: "fake.quota",
  modelId,
  doGenerate: () => {
    onCall();
    return Promise.reject(
      Object.assign(new Error("Your credit balance is too low to access the API."), { statusCode: 400 }),
    );
  },
  doStream: () => {
    onCall();
    return Promise.reject(
      Object.assign(new Error("Your credit balance is too low to access the API."), { statusCode: 400 }),
    );
  },
});

const makeAiSdkSuccessModel = (modelId: string, text: string, onCall: () => void): AiSdkLanguageModel => ({
  specificationVersion: "v3",
  provider: "fake.ok",
  modelId,
  doGenerate: () => {
    onCall();
    return Promise.resolve({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 6, text: 6, reasoning: 0 },
      },
      warnings: [],
    });
  },
  doStream: () => {
    onCall();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "text-delta", id: "t1", delta: text });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 8, noCache: 8, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 6, text: 6, reasoning: 0 },
          },
        });
        controller.close();
      },
    });
    return Promise.resolve({ stream });
  },
});

const makeServiceDouble = (opts: {
  readonly provider: "anthropic" | "openai";
  readonly model: string;
  readonly error?: LLMErrors;
  readonly text?: string;
  readonly onCall?: () => void;
}): LLMService["Type"] => {
  const response: CompletionResponse = {
    content: opts.text ?? `reply:${opts.provider}:${opts.model}`,
    stopReason: "end_turn",
    model: opts.model,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 },
  };
  return LLMService.of({
    complete: () => {
      opts.onCall?.();
      return opts.error ? Effect.fail(opts.error) : Effect.succeed(response);
    },
    stream: () => {
      opts.onCall?.();
      if (opts.error) return Effect.succeed(Stream.fail(opts.error));
      const events: StreamEvent[] = [
        { type: "text_delta", text: response.content },
        { type: "content_complete", content: response.content },
      ];
      return Effect.succeed(Stream.fromIterable(events));
    },
    completeStructured: () => {
      opts.onCall?.();
      return Effect.fail(
        opts.error ?? new LLMError({ message: "unused", provider: opts.provider }),
      );
    },
    embed: (texts) => Effect.succeed(texts.map(() => [0.1])),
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
};

describe(".withFallbacks() — red-on-cut builder seam & unified priority chain", () => {
  test("WITH vs WITHOUT .withFallbacks([...]): failing primary fails over to backup and emits ProviderFallbackActivated", async () => {
    let withPrimaryCalls = 0;
    let withBackupCalls = 0;
    let withoutPrimaryCalls = 0;

    const withEvents: AgentEvent[] = [];
    const agentWith = await ReactiveAgents.create()
      .withName("seam-fallback-with")
      .withProvider("ai-sdk", {
        model: makeAiSdkQuotaFailureModel("primary-quota", () => {
          withPrimaryCalls += 1;
        }),
      })
      .withFallbacks([
        {
          provider: "ai-sdk",
          model: "backup-healthy",
          languageModel: makeAiSdkSuccessModel("backup-healthy", "Backup succeeded cleanly.", () => {
            withBackupCalls += 1;
          }),
        },
      ])
      .withoutCircuitBreaker()
      .build();

    const agentWithout = await ReactiveAgents.create()
      .withName("seam-fallback-without")
      .withProvider("ai-sdk", {
        model: makeAiSdkQuotaFailureModel("primary-quota", () => {
          withoutPrimaryCalls += 1;
        }),
      })
      .withoutCircuitBreaker()
      .build();

    const unsub = await agentWith.subscribe((ev) => {
      if (ev._tag === "ProviderFallbackActivated") withEvents.push(ev);
    });

    try {
      const resWith = await agentWith.run("Say hello");
      expect(resWith.success).toBe(true);
      expect(resWith.output).toContain("Backup succeeded cleanly.");
      expect(withPrimaryCalls).toBe(1);
      expect(withBackupCalls).toBe(1);
      expect(withEvents.length).toBeGreaterThanOrEqual(1);
      const first = withEvents[0];
      expect(first?._tag).toBe("ProviderFallbackActivated");
      if (first?._tag === "ProviderFallbackActivated") {
        expect(first.fromProvider).toBe("ai-sdk");
        expect(first.toProvider).toBe("ai-sdk");
        expect(first.reason).toBe("quota_exhausted");
        expect(first.attemptNumber).toBe(1);
      }

      let withoutFailed = false;
      try {
        const resWithout = await agentWithout.run("Say hello");
        withoutFailed = !resWithout.success;
      } catch {
        withoutFailed = true;
      }
      expect(withoutPrimaryCalls).toBe(1);
      expect(withoutFailed).toBe(true);
    } finally {
      unsub();
      await agentWith.dispose();
      await agentWithout.dispose();
    }
  }, 15_000);

  test("standalone .withFallbacks([primary, backup]) works across agent.run() and agent.runStream() on 429 rate limits", async () => {
    const rateLimit = new LLMRateLimitError({
      message: "429 rate limit exceeded",
      provider: "anthropic",
      retryAfterMs: 2_000,
      errorClass: "rate_limit",
      retryable: true,
      status: 429,
    });

    let primaryCalls = 0;
    let backupCalls = 0;
    const agent = await ReactiveAgents.create()
      .withName("seam-fallback-stream")
      .withFallbacks([
        {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          service: makeServiceDouble({
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            error: rateLimit,
            onCall: () => {
              primaryCalls += 1;
            },
          }),
        },
        {
          provider: "openai",
          model: "gpt-4o",
          service: makeServiceDouble({
            provider: "openai",
            model: "gpt-4o",
            text: "Fallback OpenAI response.",
            onCall: () => {
              backupCalls += 1;
            },
          }),
        },
      ])
      .build();

    try {
      const chunks: string[] = [];
      for await (const ev of agent.runStream("Stream hello")) {
        if (ev._tag === "TextDelta") chunks.push(ev.text);
      }
      expect(chunks.join("")).toContain("Fallback OpenAI response.");
      expect(primaryCalls).toBeGreaterThanOrEqual(1);
      expect(backupCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await agent.dispose();
    }
  }, 15_000);

  test("auth errors fail fast by default and fail over when failoverOnAuth is true", async () => {
    const authErr = new LLMError({
      message: "Invalid API key",
      provider: "anthropic",
      errorClass: "auth",
      retryable: false,
      status: 401,
    });

    let backupCalledDefault = 0;
    const defaultAgent = await ReactiveAgents.create()
      .withName("seam-fallback-auth-default")
      .withFallbacks([
        {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          service: makeServiceDouble({ provider: "anthropic", model: "claude-sonnet-4-6", error: authErr }),
        },
        {
          provider: "openai",
          model: "gpt-4o",
          service: makeServiceDouble({
            provider: "openai",
            model: "gpt-4o",
            text: "Should not run",
            onCall: () => {
              backupCalledDefault += 1;
            },
          }),
        },
      ])
      .build();

    let backupCalledOptIn = 0;
    const optInAgent = await ReactiveAgents.create()
      .withName("seam-fallback-auth-optin")
      .withFallbacks(
        [
          {
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            service: makeServiceDouble({ provider: "anthropic", model: "claude-sonnet-4-6", error: authErr }),
          },
          {
            provider: "openai",
            model: "gpt-4o",
            service: makeServiceDouble({
              provider: "openai",
              model: "gpt-4o",
              text: "Opt-in auth fallback succeeded.",
              onCall: () => {
                backupCalledOptIn += 1;
              },
            }),
          },
        ],
        { failoverOnAuth: true },
      )
      .build();

    try {
      let defaultFailed = false;
      try {
        const res = await defaultAgent.run("Check auth");
        defaultFailed = !res.success;
      } catch {
        defaultFailed = true;
      }
      expect(defaultFailed).toBe(true);
      expect(backupCalledDefault).toBe(0);

      const resOptIn = await optInAgent.run("Check auth");
      expect(resOptIn.success).toBe(true);
      expect(resOptIn.output).toContain("Opt-in auth fallback succeeded.");
      expect(backupCalledOptIn).toBe(1);
    } finally {
      await defaultAgent.dispose();
      await optInAgent.dispose();
    }
  }, 15_000);

  test("surfaces LLMProviderFallbackExhaustedError with quotaExhausted=true when all providers deplete quota", async () => {
    const quotaA = new LLMError({
      message: "Your credit balance is too low",
      provider: "anthropic",
      errorClass: "quota",
      retryable: false,
      status: 400,
    });
    const quotaB = new LLMError({
      message: "You exceeded your current quota",
      provider: "openai",
      errorClass: "quota",
      retryable: false,
      status: 429,
    });

    const agent = await ReactiveAgents.create()
      .withName("seam-fallback-quota-exhausted")
      .withFallbacks([
        {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          service: makeServiceDouble({ provider: "anthropic", model: "claude-sonnet-4-6", error: quotaA }),
        },
        {
          provider: "openai",
          model: "gpt-4o",
          service: makeServiceDouble({ provider: "openai", model: "gpt-4o", error: quotaB }),
        },
      ])
      .build();

    try {
      let caught: unknown;
      try {
        await agent.run("Test quota exhaustion");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      const exhausted = findProviderFallbackExhaustedError(caught);
      expect(exhausted).toBeInstanceOf(LLMProviderFallbackExhaustedError);
      expect(exhausted?.quotaExhausted).toBe(true);
      expect(exhausted?.quotaExhaustedProviders).toEqual(["anthropic", "openai"]);
    } finally {
      await agent.dispose();
    }
  }, 15_000);

  test("toConfig() and agentConfigToBuilder() round-trip fallback chain without leaking secrets", async () => {
    const builder = ReactiveAgents.create()
      .withName("fallback-config-roundtrip")
      .withProvider("anthropic")
      .withFallbacks(
        [
          { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "sk-secret-never-serialize" },
          { provider: "openai", model: "gpt-4o", baseUrl: "https://proxy.example/v1" },
        ],
        { failoverOnAuth: true },
      );

    const config = builder.toConfig();
    expect(config.fallbacks).toEqual({
      chain: [
        { provider: "anthropic", model: "claude-sonnet-4-6" },
        { provider: "openai", model: "gpt-4o", baseUrl: "https://proxy.example/v1" },
      ],
      failoverOnAuth: true,
    });
    expect(JSON.stringify(config)).not.toContain("sk-secret-never-serialize");

    const rebuilt = (await agentConfigToBuilder(config)).toConfig();
    expect(rebuilt.fallbacks).toEqual(config.fallbacks);

    // Provider-key preflight allows hosted primary when a fallback chain provides another provider
    expect(
      providerKeyCheckFor({
        _provider: "anthropic",
        _fallbackConfig: {
          chain: [
            { provider: "anthropic", model: "claude-sonnet-4-6" },
            { provider: "ollama", model: "qwen3:8b" },
          ],
        },
      }),
    ).toBeUndefined();
  });
});
