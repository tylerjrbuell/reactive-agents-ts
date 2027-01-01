/**
 * max-output-tokens-recovery.test.ts
 *
 * TDD tests for two-stage max_output_tokens recovery in the kernel think phase.
 *
 * Stage 1: When stop_reason === "max_tokens" and no prior override, set
 *          maxOutputTokensOverride = escalatedOutputBudget(truncating cap)
 *          (4 x the cap, at most 64_000), re-run same request.
 * Stage 2: When override already set, inject recovery message and continue.
 *          Maximum 3 Stage 2 attempts.
 * Exhausted: After 3 Stage 2 attempts, surface status "failed".
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import type { StreamEvent } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../../../src/kernel/capabilities/reason/think.js";
import {
  transitionState,
  noopHooks,
  type KernelState,
  type KernelContext,
} from "../../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../../src/context/context-profile.js";
import { TextParseDriver } from "@reactive-agents/tools";

// ── Minimal state factory ─────────────────────────────────────────────────────

function makeState(overrides: Partial<KernelState> = {}): KernelState {
  return {
    taskId: "test-task",
    strategy: "reactive",
    kernelType: "react",
    steps: [],
    toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(),
    iteration: 0,
    tokens: 0,
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 0,
    meta: { maxIterations: 10 },
    controllerDecisionLog: [],
    messages: [],
    ...overrides,
  } as KernelState;
}

// ── Minimal KernelContext factory ─────────────────────────────────────────────

function makeContext(overrides: Partial<KernelContext["input"]> = {}): KernelContext {
  return {
    input: {
      task: "Do a task",
      availableToolSchemas: [],
      ...overrides,
    },
    profile: CONTEXT_PROFILES["mid"],
    compression: {
      enabled: false,
      maxResultChars: 4000,
      previewLines: 10,
      arrayPreviewItems: 5,
    },
    toolService: { _tag: "None" },
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
}

// ── Custom LLM mock that returns max_tokens stop reason ───────────────────────

/**
 * Creates a Layer for LLMService where stream() emits a content_complete
 * event with stopReason: "max_tokens" (i.e. LLM hit its output limit).
 */
function makeMaxTokensLLMLayer() {
  const events: StreamEvent[] = [
    { type: "text_delta", text: "Partial response that got cut off" },
    { type: "content_complete", content: "Partial response that got cut off", stopReason: "max_tokens" },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 50, totalTokens: 60, estimatedCost: 0 } },
  ];

  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: () => Effect.succeed({ content: "", stopReason: "end_turn" as const, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }, model: "test" }),
      stream: (_req) => Effect.succeed(Stream.fromIterable(events) as any),
      embed: (texts) => Effect.succeed(texts.map(() => new Array(768).fill(0))),
      countTokens: (msgs) => Effect.succeed(msgs.length * 10),
      getModelConfig: () => Effect.succeed({ provider: "anthropic" as const, model: "test-model" }),
      getStructuredOutputCapabilities: () => Effect.succeed({ nativeJsonMode: true, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      completeStructured: () => Effect.succeed({} as any),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
    }),
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("max_output_tokens recovery — think phase", () => {
  const layer = makeMaxTokensLLMLayer();

  // ── 0-tool prose max_tokens bounded recovery (no 4x escalation) ──────────

  it("0-tool prose max_tokens: takes 1 bounded recovery turn without setting 4x maxOutputTokensOverride", async () => {
    const state = makeState();
    const context = makeContext();

    const result = await Effect.runPromise(
      handleThinking(state, context).pipe(Effect.provide(layer)),
    );

    expect(result.status).not.toBe("failed");
    expect(result.maxOutputTokensOverride).toBeUndefined();
    expect(result.maxOutputTokensRecoveryCount).toBe(1);
    const lastMsg = result.messages[result.messages.length - 1];
    expect(lastMsg).toBeDefined();
    expect(lastMsg.role).toBe("user");
    expect((lastMsg as any).content).toContain("used the whole output budget");
    expect(result.iteration).toBe(state.iteration);
  });

  it("0-tool prose max_tokens: fails fast with terminatedBy='thinking_runaway' on repeat after 1 recovery", async () => {
    const state = makeState({
      maxOutputTokensRecoveryCount: 1,
    } as any);
    const context = makeContext();

    const result = await Effect.runPromise(
      handleThinking(state, context).pipe(Effect.provide(layer)),
    );

    expect(result.status).toBe("failed");
    expect(result.error).toContain("thinking runaway");
    expect(result.meta.terminatedBy).toBe("thinking_runaway");
    expect(result.maxOutputTokensOverride).toBeUndefined();
  });

  // ── Normal flow unaffected ─────────────────────────────────────────────────

  it("Normal flow: end_turn stop reason is unaffected", async () => {
    const normalEvents: StreamEvent[] = [
      { type: "text_delta", text: "Here is my answer to the task." },
      { type: "content_complete", content: "Here is my answer to the task." },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 30, totalTokens: 40, estimatedCost: 0 } },
    ];

    const normalLayer = Layer.succeed(
      LLMService,
      LLMService.of({
        complete: () => Effect.succeed({ content: "", stopReason: "end_turn" as const, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }, model: "test" }),
        stream: (_req) => Effect.succeed(Stream.fromIterable(normalEvents) as any),
        embed: (texts) => Effect.succeed(texts.map(() => new Array(768).fill(0))),
        countTokens: (msgs) => Effect.succeed(msgs.length * 10),
        getModelConfig: () => Effect.succeed({ provider: "anthropic" as const, model: "test-model" }),
        getStructuredOutputCapabilities: () => Effect.succeed({ nativeJsonMode: true, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
        completeStructured: () => Effect.succeed({} as any),
        capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
      }),
    );

    const state = makeState();
    const context = makeContext();

    const result = await Effect.runPromise(
      handleThinking(state, context).pipe(Effect.provide(normalLayer)),
    );

    // Normal end_turn should work fine — no failed, no maxOutputTokensOverride
    expect(result.status).not.toBe("failed");
    expect((result as any).maxOutputTokensOverride).toBeUndefined();
    expect((result as any).maxOutputTokensRecoveryCount ?? 0).toBe(0);
  });

  // ── Recovery state cleared after successful response ─────────────────────

  it("Recovery cleared: maxOutputTokensOverride and maxOutputTokensRecoveryCount are undefined after a successful end_turn response when override was previously set", async () => {
    const normalEvents: StreamEvent[] = [
      { type: "text_delta", text: "Here is my answer to the task after recovery." },
      { type: "content_complete", content: "Here is my answer to the task after recovery." },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 30, totalTokens: 40, estimatedCost: 0 } },
    ];

    const normalLayer = Layer.succeed(
      LLMService,
      LLMService.of({
        complete: () => Effect.succeed({ content: "", stopReason: "end_turn" as const, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }, model: "test" }),
        stream: (_req) => Effect.succeed(Stream.fromIterable(normalEvents) as any),
        embed: (texts) => Effect.succeed(texts.map(() => new Array(768).fill(0))),
        countTokens: (msgs) => Effect.succeed(msgs.length * 10),
        getModelConfig: () => Effect.succeed({ provider: "anthropic" as const, model: "test-model" }),
        getStructuredOutputCapabilities: () => Effect.succeed({ nativeJsonMode: true, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
        completeStructured: () => Effect.succeed({} as any),
        capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
      }),
    );

    // Simulate post-Stage-1 state: override was set in a prior recovery iteration
    const state = makeState({
      maxOutputTokensOverride: 64_000,
      maxOutputTokensRecoveryCount: 1,
    } as any);
    const context = makeContext();

    const result = await Effect.runPromise(
      handleThinking(state, context).pipe(Effect.provide(normalLayer)),
    );

    // Recovery state must be cleared — the override persisting would silently
    // inflate billing for all remaining iterations.
    expect((result as any).maxOutputTokensOverride).toBeUndefined();
    expect((result as any).maxOutputTokensRecoveryCount).toBeUndefined();
  });
});
