import { describe, expect, it } from "bun:test";
import { Data, Effect, Layer, Stream } from "effect";
import {
  LLMError,
  LLMService,
  type CompletionRequest,
  type CompletionResponse,
  type LLMMessage,
  type ModelConfig,
  type ProviderCapabilities,
  type StreamEvent,
  type StructuredCompletionRequest,
  type StructuredOutputCapabilities,
} from "@reactive-agents/llm-provider";
import { ToolApprovalGate, ToolPolicyGate } from "@reactive-agents/tools";
import {
  generateAgentId,
  generateTaskId,
  type Task,
} from "@reactive-agents/core";
import { makeObservableLogger } from "@reactive-agents/observability";
import {
  BotLifecycleHooks,
  BotLifecycleHooksLive,
  createDecisionGateEscalationHook,
  evaluateBotWakeup,
  makeBotLifecycleHooks,
  type EscalationContext,
  type QuotaExhaustedContext,
  type StuckContext,
} from "../../src/services/bot-lifecycle-hooks.js";
import { buildToolPolicyLayer } from "../../src/runtime-policy-layer.js";
import { compileBotHomePolicy } from "../../src/bot-home-policy.js";
import {
  buildEffectiveLlmLayer,
  withQuotaExhaustedHook,
} from "../../src/runtime-llm-fallback.js";
import { observeRunExit } from "../../src/engine/execute-run-exit.js";
import type { DecisionGate } from "../../src/services/run-ledger-facts.js";

class SimulatedRunFailure extends Data.TaggedError("SimulatedRunFailure")<{
  readonly message: string;
}> {}

function makeFailingLlmLayer(provider: "openai" | "anthropic", message: string): Layer.Layer<LLMService> {
  const err = new LLMError({
    message,
    provider,
    errorClass: "quota",
    status: 402,
  });
  const modelConfig: ModelConfig = { provider, model: `${provider}-test` };
  const caps: ProviderCapabilities = {
    supportsToolCalling: true,
    supportsStreaming: true,
    supportsStructuredOutput: true,
    supportsLogprobs: false,
  };
  const structuredCaps: StructuredOutputCapabilities = {
    nativeJsonMode: false,
    jsonSchemaEnforcement: false,
    prefillSupport: false,
    grammarConstraints: false,
  };
  return Layer.succeed(LLMService, {
    complete: (_req: CompletionRequest) => Effect.fail(err),
    stream: (_req: CompletionRequest) =>
      Effect.succeed(Stream.fail(err) as Stream.Stream<StreamEvent, typeof err>),
    completeStructured: <A>(_req: StructuredCompletionRequest<A>) => Effect.fail(err),
    embed: (_texts: readonly string[]) => Effect.fail(err),
    countTokens: (_messages: readonly LLMMessage[]) => Effect.succeed(1),
    getModelConfig: () => Effect.succeed(modelConfig),
    getStructuredOutputCapabilities: () => Effect.succeed(structuredCaps),
    capabilities: () => Effect.succeed(caps),
  });
}

function makeSuccessLlmLayer(provider: "openai" | "anthropic"): Layer.Layer<LLMService> {
  const modelConfig: ModelConfig = { provider, model: `${provider}-ok` };
  const caps: ProviderCapabilities = {
    supportsToolCalling: true,
    supportsStreaming: true,
    supportsStructuredOutput: true,
    supportsLogprobs: false,
  };
  const structuredCaps: StructuredOutputCapabilities = {
    nativeJsonMode: false,
    jsonSchemaEnforcement: false,
    prefillSupport: false,
    grammarConstraints: false,
  };
  const okResp: CompletionResponse = {
    content: "ok",
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 },
    model: `${provider}-ok`,
  };
  return Layer.succeed(LLMService, {
    complete: () => Effect.succeed(okResp),
    stream: () => Effect.succeed(Stream.empty),
    completeStructured: <A>() => Effect.succeed({} as A),
    embed: () => Effect.succeed([[0.1]]),
    countTokens: () => Effect.succeed(1),
    getModelConfig: () => Effect.succeed(modelConfig),
    getStructuredOutputCapabilities: () => Effect.succeed(structuredCaps),
    capabilities: () => Effect.succeed(caps),
  });
}

describe("bot-lifecycle-hooks", () => {
  describe("preWake", () => {
    it("merges annotations and systemNote across hooks in order", async () => {
      const order: string[] = [];
      const hooks = makeBotLifecycleHooks({
        preWake: [
          () => {
            order.push("first");
            return {
              action: "annotate",
              annotations: { priority: "high" },
              systemNote: "First note",
            };
          },
          async () => {
            order.push("second");
            return {
              action: "annotate",
              annotations: { source: "peer" },
              systemNote: "Second note",
            };
          },
        ],
      });

      const evaluation = await Effect.runPromise(
        evaluateBotWakeup({ botId: "bot-1", origin: "bot:send" }, hooks),
      );

      expect(order).toEqual(["first", "second"]);
      expect(evaluation.shouldWake).toBe(true);
      expect(evaluation.decision.action).toBe("annotate");
      expect(evaluation.annotations).toEqual({ priority: "high", source: "peer" });
      expect(evaluation.systemNotes).toEqual(["First note", "Second note"]);
    });

    it("short-circuits on first skip without invoking later hooks", async () => {
      let secondCalled = false;
      const hooks = makeBotLifecycleHooks({
        preWake: [
          () => ({ action: "skip", reason: "quiet-hours" }),
          () => {
            secondCalled = true;
            return { action: "allow" };
          },
        ],
      });

      const decision = await Effect.runPromise(
        hooks.runPreWake({ botId: "bot-1", origin: "cron" }),
      );

      expect(decision.action).toBe("skip");
      expect(decision.reason).toBe("quiet-hours");
      expect(secondCalled).toBe(false);
    });

    it("fails closed to skip when a preWake hook fails or dies", async () => {
      const hooks = makeBotLifecycleHooks({
        preWake: [
          () => Effect.die("broken guardrail"),
        ],
      });

      const decision = await Effect.runPromise(
        hooks.runPreWake({ botId: "bot-1", origin: "webhook" }),
      );

      expect(decision.action).toBe("skip");
      expect(decision.reason).toContain("fail-closed");
    });

    it("resolves ambient BotLifecycleHooks layer via evaluateBotWakeup", async () => {
      const evaluation = await Effect.runPromise(
        evaluateBotWakeup({ botId: "bot-1", origin: "bot:send" }).pipe(
          Effect.provide(
            BotLifecycleHooksLive({
              preWake: () => ({ action: "skip", reason: "ambient-skip" }),
            }),
          ),
        ),
      );

      expect(evaluation.shouldWake).toBe(false);
      expect(evaluation.decision.reason).toBe("ambient-skip");
    });
  });

  describe("onStuck and onEscalate chaining", () => {
    it("chains onStuck action='escalate' into runOnEscalate and opens DecisionGate", async () => {
      const openedInputs: Array<{ gateId: string; workItemId: string; kind: string; prompt: string }> = [];
      const escalationHook = createDecisionGateEscalationHook({
        workItemId: "wi-123",
        gateIdGenerator: () => "gate-fixed-1",
        openDecisionGate: (input) => {
          openedInputs.push({
            gateId: input.gateId,
            workItemId: input.workItemId,
            kind: input.kind,
            prompt: input.prompt,
          });
          const gate: DecisionGate = {
            gateId: input.gateId,
            workItemId: input.workItemId,
            kind: input.kind,
            prompt: input.prompt,
            status: "pending",
            createdAt: input.timestamp ?? Date.now(),
          };
          return gate;
        },
      });

      const base = makeBotLifecycleHooks({
        onStuck: () => ({ handled: true, action: "escalate", note: "loop stuck" }),
      });
      const composed = base.withHooks({ onEscalate: escalationHook });

      const outcome = await Effect.runPromise(
        composed.runOnStuck({
          botId: "bot-1",
          agentId: "agent-1",
          reason: "loop-detected",
          summary: "Repeated identical tool call 4 times",
        }),
      );

      expect(outcome.handled).toBe(true);
      expect(outcome.escalated).toBe(true);
      expect(outcome.gateId).toBe("gate-fixed-1");
      expect(openedInputs).toHaveLength(1);
      expect(openedInputs[0]!.workItemId).toBe("wi-123");
      expect(openedInputs[0]!.kind).toBe("decision");
    });
  });

  describe("runtime wiring", () => {
    it("notifies onEscalate and ambient BotLifecycleHooks on policy denial, budget exceeded, and approval denial", async () => {
      const directEscalations: EscalationContext[] = [];
      const ambientEscalations: EscalationContext[] = [];

      const compiled = await Effect.runPromise(
        compileBotHomePolicy(
          {
            schemaVersion: 1,
            id: "bot-policy-test",
            name: "Policy Bot",
            autonomy: {
              defaultAction: "deny",
              tools: {
                rules: {
                  "limited-tool": { action: "allow", maxCalls: 1 },
                  "risky-tool": { action: "require-approval" },
                },
              },
            },
          },
          {
            onApprove: () => ({ approved: false, reason: "human said no" }),
            onEscalate: (ctx) => {
              directEscalations.push(ctx);
              return { handled: true, action: "notify" };
            },
          },
        ),
      );

      expect(compiled.policy.tools.onEscalate).toBeDefined();

      const policyLayer = buildToolPolicyLayer(
        compiled.policy.tools,
      ) as Layer.Layer<ToolPolicyGate | ToolApprovalGate>;
      const hooksLayer = BotLifecycleHooksLive({
        onEscalate: (ctx) => {
          ambientEscalations.push(ctx);
          return { handled: true, action: "recorded" };
        },
      });

      const program = Effect.gen(function* () {
        const gate = yield* ToolPolicyGate;
        const approvalGate = yield* ToolApprovalGate;

        const d1 = yield* gate.evaluate({
          toolName: "forbidden-tool",
          riskLevel: "low",
          requiresApproval: false,
          arguments: {},
          agentId: "agent-1",
          sessionId: "sess-1",
        });
        expect(d1.decision).toBe("deny");

        const a1 = yield* gate.evaluate({
          toolName: "limited-tool",
          riskLevel: "low",
          requiresApproval: false,
          arguments: {},
          agentId: "agent-1",
          sessionId: "sess-1",
        });
        expect(a1.decision).toBe("allow");

        const d2 = yield* gate.evaluate({
          toolName: "limited-tool",
          riskLevel: "low",
          requiresApproval: false,
          arguments: {},
          agentId: "agent-1",
          sessionId: "sess-1",
        });
        expect(d2.decision).toBe("deny");

        const app = yield* approvalGate.authorize({
          toolName: "risky-tool",
          riskLevel: "high",
          requiresApproval: true,
          arguments: {},
          agentId: "agent-1",
          sessionId: "sess-1",
        });
        expect(app.approved).toBe(false);
      });

      await Effect.runPromise(
        program.pipe(Effect.provide(Layer.merge(policyLayer, hooksLayer))),
      );

      expect(directEscalations.map((e) => e.source)).toEqual([
        "tool-policy-denied",
        "tool-budget-exceeded",
        "tool-approval-denied",
      ]);
      expect(ambientEscalations.map((e) => e.source)).toEqual([
        "tool-policy-denied",
        "tool-budget-exceeded",
        "tool-approval-denied",
      ]);
    });

    it("notifies onQuotaExhausted on single-provider quota error and fallback chain exhaustion", async () => {
      const seenSingle: QuotaExhaustedContext[] = [];
      const wrappedSingle = withQuotaExhaustedHook(
        makeFailingLlmLayer("openai", "insufficient_quota: billing limit reached"),
        (ctx) => {
          seenSingle.push(ctx);
          return { handled: true, action: "pause" };
        },
      );

      const singleErr = await Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            const llm = yield* LLMService;
            return yield* llm.complete({ messages: [{ role: "user", content: "hi" }] });
          }).pipe(Effect.provide(wrappedSingle)),
        ),
      );
      expect(singleErr._tag).toBe("LLMError");
      expect(seenSingle).toHaveLength(1);
      expect(seenSingle[0]!.allProvidersExhausted).toBe(true);
      expect(seenSingle[0]!.quotaExhausted).toBe(true);

      const seenChain: QuotaExhaustedContext[] = [];
      const fallbackLayer = buildEffectiveLlmLayer(
        {
          agentId: "bot-quota",
          provider: "openai",
          fallbackConfig: {
            chain: [
              { provider: "openai", layer: makeFailingLlmLayer("openai", "quota exceeded") },
              { provider: "anthropic", layer: makeSuccessLlmLayer("anthropic") },
            ],
            onQuotaExhausted: (ctx) => {
              seenChain.push(ctx);
              return { handled: true, action: "recorded" };
            },
          },
        },
        makeFailingLlmLayer("openai", "quota exceeded"),
      );

      const okResp = await Effect.runPromise(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          return yield* llm.complete({ messages: [{ role: "user", content: "hi" }] });
        }).pipe(Effect.provide(fallbackLayer)),
      );
      expect(okResp.content).toBe("ok");
      expect(seenChain).toHaveLength(1);
      expect(seenChain[0]!.allProvidersExhausted).toBe(false);
      expect(seenChain[0]!.quotaExhausted).toBe(true);
      expect(seenChain[0]!.provider).toBe("openai");

      const seenAllExhausted: QuotaExhaustedContext[] = [];
      const allFailLayer = buildEffectiveLlmLayer(
        {
          agentId: "bot-quota-all",
          provider: "openai",
          fallbackConfig: {
            chain: [
              { provider: "openai", layer: makeFailingLlmLayer("openai", "quota exceeded A") },
              { provider: "anthropic", layer: makeFailingLlmLayer("anthropic", "quota exceeded B") },
            ],
            onQuotaExhausted: (ctx) => {
              seenAllExhausted.push(ctx);
              return { handled: true, action: "pause" };
            },
          },
        },
        makeFailingLlmLayer("openai", "quota exceeded A"),
      );

      const exhaustedErr = await Effect.runPromise(
        Effect.flip(
          Effect.gen(function* () {
            const llm = yield* LLMService;
            return yield* llm.complete({ messages: [{ role: "user", content: "hi" }] });
          }).pipe(Effect.provide(allFailLayer)),
        ),
      );
      expect(exhaustedErr._tag).toBe("LLMProviderFallbackExhaustedError");
      expect(seenAllExhausted.some((c) => c.allProvidersExhausted === false)).toBe(true);
      expect(
        seenAllExhausted.some(
          (c) => c.allProvidersExhausted === true && c.quotaExhausted === true && c.attempts === 2,
        ),
      ).toBe(true);
    });

    it("invokes BotLifecycleHooks.runOnStuck from observeRunExit on non-interrupt failure", async () => {
      const stuckEvents: StuckContext[] = [];
      const noopLogger = await Effect.runPromise(makeObservableLogger({ live: false }));
      const task: Task = {
        id: generateTaskId(),
        agentId: generateAgentId(),
        type: "query",
        input: "test",
        priority: "medium",
        status: "running",
        metadata: { context: { runContext: { runId: "run-99" } } },
        createdAt: new Date(),
      };

      const err = await Effect.runPromise(
        Effect.flip(
          Effect.fail(
            new SimulatedRunFailure({ message: "Max iterations reached in kernel" }),
          ).pipe(
            observeRunExit({
              logger: noopLogger,
              eb: null,
              task,
              agentId: "bot-exit-1",
              executionStartMs: Date.now(),
            }),
            Effect.provide(
              BotLifecycleHooksLive({
                onStuck: (ctx) => {
                  stuckEvents.push(ctx);
                  return { handled: true, action: "recorded" };
                },
              }),
            ),
          ),
        ),
      );

      expect(err._tag).toBe("SimulatedRunFailure");
      expect(stuckEvents).toHaveLength(1);
      expect(stuckEvents[0]!.botId).toBe("bot-exit-1");
      expect(stuckEvents[0]!.runId).toBe("run-99");
      expect(stuckEvents[0]!.reason).toBe("max-iterations");
    });
  });
});
