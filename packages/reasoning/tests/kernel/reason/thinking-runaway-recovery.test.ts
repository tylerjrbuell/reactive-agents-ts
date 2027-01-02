// Run: bun test packages/reasoning/tests/kernel/reason/thinking-runaway-recovery.test.ts --timeout 20000
//
// H3 baseline 2026-11-05, defect 3 (trace 01M6PGRP1VPDDD0ENTKMEKCT1T, qwen rw-7
// run0): a think call stopped at max_tokens with EMPTY content after ~99 s of
// thinking. Stage-1 recovery re-ran it at maxOutputTokensOverride 64_000 for 44 s
// more, and every qwen rw-7 cell hit the 150 s timeout. Empty content with a
// thinking body is a runaway, not a truncated answer: it must not get a bigger
// budget. It gets one retry at the same budget, then an honest failure, and the
// trace records a `thinking-runaway` signal.
//
// RED-ON-CUT: in normalize-think-response.ts, delete the isThinkingRunaway(...)
// early return and the first test fails (an escalated override is set).
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { LLMService, TestLLMService, type CompletionRequest, type StreamEvent } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { NativeFCDriver, TextParseDriver } from "@reactive-agents/tools";
import { handleThinking } from "../../../src/kernel/capabilities/reason/think.js";
import { prepareThinkGatewayCall } from "../../../src/kernel/capabilities/reason/prepare-think-gateway-call.js";
import { resolveHarnessConfig } from "../../../src/harness-config.js";
import { noopHooks, type KernelContext, type KernelState } from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import { NO_TOOL_EVIDENCE } from "../../../src/kernel/capabilities/verify/requirement-state.js";
import {
  POST_RUNAWAY_TRUNCATION_MESSAGE,
  THINKING_ONLY_MESSAGE,
  THINKING_RUNAWAY_MESSAGE,
  THINKING_RUNAWAY_RETRY_BUDGET_FLOOR,
  hasSuccessfulToolCall,
  isThinkingRunaway,
  isThinkingRunawayRetry,
  thinkingRunawayRetryBudget,
} from "../../../src/kernel/capabilities/reason/thinking-runaway.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { hashPromptPrefix } from "../../../src/kernel/utils/prefix-hash.js";
import { deriveTerminatedBy } from "../../../src/kernel/loop/terminate-reason.js";
import { emitTerminalDecision } from "../../../src/kernel/loop/runner-helpers/terminal-decision.js";

const LONG_THINKING = "Let me think about this. ".repeat(400);

function makeState(overrides: Partial<KernelState> = {}): KernelState {
  return {
    taskId: "thinking-runaway",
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
    evidence: NO_TOOL_EVIDENCE,
    ...overrides,
  } as KernelState;
}

const context: KernelContext = {
  input: { task: "Do a task", availableToolSchemas: [] },
  profile: CONTEXT_PROFILES["local"],
  compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
  toolService: { _tag: "None" },
  hooks: noopHooks,
  toolCallingDriver: new TextParseDriver(),
} as KernelContext;

function llmLayer(content: string) {
  const events: StreamEvent[] = [
    { type: "thinking_delta", thinking: LONG_THINKING },
    ...(content ? [{ type: "text_delta" as const, text: content }] : []),
    { type: "content_complete", content, stopReason: "max_tokens", thinking: LONG_THINKING },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 7200, totalTokens: 7210, estimatedCost: 0 } },
  ];
  const base = TestLLMService([{ text: "" }]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      stream: () => Effect.succeed(Stream.fromIterable(events)),
      getModelConfig: () => Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen3:4b" })),
    }),
  );
}

async function think(state: KernelState, content: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
      const result = yield* handleThinking(state, context);
      const signals = (yield* Ref.get(events)).flatMap((e) =>
        e._tag === "HarnessSignalInjectedEmitted" && e.origin === "thinking-runaway" ? [e] : [],
      );
      return { result, signals };
    }).pipe(Effect.provide(Layer.mergeAll(llmLayer(content), EventBusLive))),
  );
}

describe("thinking runaway at max_tokens", () => {
  it("does not escalate the budget: one retry at the same budget with a recovery turn", async () => {
    const { result, signals } = await think(makeState(), "");
    expect(result.status).not.toBe("failed");
    expect(result.maxOutputTokensOverride).toBeUndefined();
    expect(result.maxOutputTokensRecoveryCount).toBe(1);
    const last = result.messages[result.messages.length - 1];
    expect(last).toMatchObject({ role: "user", content: THINKING_RUNAWAY_MESSAGE });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.metadata).toMatchObject({ attempt: 1, exhausted: false, thinkingChars: LONG_THINKING.length });
  });

  it("a second runaway after the retry fails the run honestly and records it", async () => {
    const { result, signals } = await think(makeState({ maxOutputTokensRecoveryCount: 1 }), "");
    expect(result.status).toBe("failed");
    expect(result.error).toContain("thinking runaway");
    expect(result.meta.terminatedBy).toBe("thinking_runaway");
    expect(deriveTerminatedBy(result)).toEqual({
      terminatedBy: "guard_stop",
      rawTerminatedBy: "thinking_runaway",
    });
    expect(signals[0]!.metadata).toMatchObject({ attempt: 2, exhausted: true });
  });

  it("0-tool prose truncation at max_tokens also avoids 4x escalation and uses 1 bounded recovery", async () => {
    const { result, signals } = await think(makeState(), "Here is the partial answer that got cut");
    expect(result.maxOutputTokensOverride).toBeUndefined();
    expect(result.maxOutputTokensRecoveryCount).toBe(1);
    expect(signals).toHaveLength(1);
  });
});

// Plan 9 #9: the one retry drops thinking (CompletionRequest.thinking = false,
// 63efee770). Same budget + thinking still on tends to run away again.
// RED-ON-CUT: drop the `thinking: false` spread in prepare-think-gateway-call.ts
// and the retry assertion fails (request.thinking is undefined).
describe("thinking runaway retry turns thinking off", () => {
  async function thinkRecording(state: KernelState) {
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "" }]);
    const events: StreamEvent[] = [
      { type: "thinking_delta", thinking: LONG_THINKING },
      { type: "content_complete", content: "", stopReason: "max_tokens", thinking: LONG_THINKING },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 7200, totalTokens: 7210, estimatedCost: 0 } },
    ];
    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          requests.push(req);
          return Effect.succeed(Stream.fromIterable(events));
        },
        getModelConfig: () => Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen3:4b" })),
      }),
    );
    const result = await Effect.runPromise(
      handleThinking(state, context).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
    return { result, requests };
  }

  it("first call leaves thinking unset; the retry sends thinking: false", async () => {
    const first = await thinkRecording(makeState());
    expect(first.requests).toHaveLength(1);
    expect(first.requests[0]!.thinking).toBeUndefined();
    expect(isThinkingRunawayRetry(first.result)).toBe(true);

    const retry = await thinkRecording(first.result);
    expect(retry.requests).toHaveLength(1);
    expect(retry.requests[0]!.thinking).toBe(false);
  });

  // RED-ON-CUT: restore the `last message === recovery text` check (drop the
  // steeringId skip in isThinkingRunawayRetry) and this fails: the retry runs
  // with thinking unset and runs away again.
  it("a steering message drained between the recovery turn and the retry keeps thinking off", async () => {
    const first = await thinkRecording(makeState());
    const steered = {
      ...first.result,
      messages: [...first.result.messages, { role: "user" as const, content: "also check the logs", steeringId: "steer-1" }],
    } as KernelState;
    expect(isThinkingRunawayRetry(steered)).toBe(true);
    const retry = await thinkRecording(steered);
    expect(retry.requests[0]!.thinking).toBe(false);
  });

  it("a steering message after an ordinary user turn does not start a retry", () => {
    const state = makeState({
      messages: [
        { role: "user", content: "goal" },
        { role: "user", content: "steer", steeringId: "steer-2" },
      ],
    });
    expect(isThinkingRunawayRetry(state)).toBe(false);
  });

  it("CONTROL: a Stage-2 recovery turn (truncated answer) keeps thinking unset", async () => {
    const state = makeState({
      maxOutputTokensOverride: 64_000,
      maxOutputTokensRecoveryCount: 1,
      messages: [{ role: "user", content: "[Harness] Output token limit hit. Resume directly." }],
    });
    expect(isThinkingRunawayRetry(state)).toBe(false);
    const { requests } = await thinkRecording(state);
    expect(requests[0]!.thinking).toBeUndefined();
  });
});

// Thinking-only reply at a natural stop (run 01M8WDC8TYVHB07XSREC5WT7ZP,
// gemma4:e4b): empty content, unlabelled thinking, end_turn, no tool call. The
// thinking is not the thought and the turn takes the runaway's bounded
// recovery: one retry with thinking off, then an honest failure.
// RED-ON-CUT: delete the thinking-only early return in
// normalize-think-response.ts and the first case fails (no recovery turn).
describe("thinking-only reply at end_turn", () => {
  async function thinkEndTurn(state: KernelState, thinking: string) {
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "" }]);
    const events: StreamEvent[] = [
      { type: "thinking_delta", thinking },
      { type: "content_complete", content: "", stopReason: "end_turn", thinking },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 400, totalTokens: 410, estimatedCost: 0 } },
    ];
    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          requests.push(req);
          return Effect.succeed(Stream.fromIterable(events));
        },
      }),
    );
    const result = await Effect.runPromise(
      handleThinking(state, context).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
    return { result, requests };
  }

  it("first thinking-only reply: no thought step, one recovery turn, retry sends thinking off", async () => {
    const first = await thinkEndTurn(makeState(), LONG_THINKING);
    expect(first.result.status).not.toBe("failed");
    expect(first.result.steps.some((s) => s.content.includes("Let me think"))).toBe(false);
    expect(first.result.messages[first.result.messages.length - 1]).toMatchObject({ role: "user", content: THINKING_ONLY_MESSAGE });
    expect(first.result.maxOutputTokensRecoveryCount).toBe(1);
    const retry = await thinkEndTurn(first.result, LONG_THINKING);
    expect(retry.requests[0]!.thinking).toBe(false);
    expect(retry.result.status).toBe("failed");
    expect(retry.result.error).toContain("thinking-only reply");
  });

  it("CONTROL: a labelled FINAL ANSWER inside the thinking is still rescued, no recovery", async () => {
    const { result } = await thinkEndTurn(makeState(), `${LONG_THINKING}FINAL ANSWER: 42`);
    expect(result.messages.some((m) => m.content === THINKING_ONLY_MESSAGE)).toBe(false);
    expect(result.steps.find((s) => s.type === "thought")?.content).toBe("FINAL ANSWER: 42");
  });
});

describe("isThinkingRunaway (seam pin)", () => {
  it("needs empty visible content, no tool call and a thinking body", () => {
    expect(isThinkingRunaway("", "thought", 0)).toBe(true);
    expect(isThinkingRunaway("<think>only inline thinking</think>  ", "", 0)).toBe(true);
    expect(isThinkingRunaway("", "thought", 1)).toBe(false);
    expect(isThinkingRunaway("answer", "thought", 0)).toBe(false);
    expect(isThinkingRunaway("", "", 0)).toBe(false);
  });
});

// HIL R4D — Post-runaway 3-call cascade break (H3 R4A qwen3:4b|rw-7b runs
// 01MAXKWH7KDQ1EZEQP49XQE39G, 01MAXMZC6JVGXDZ9RBPWC8XPKG, 01MAXNRNSGE6C8B9Z8WAR305Q7):
// Call 1 thinking-runaway (7200 tok) -> Call 2 thinking:false content-runaway
// hitting max_tokens -> previously triggered Stage-1 4x escalation (28800 tok)
// and aborted at 180s.
//
// RED-ON-CUT: remove the `if (isThinkingRunawayRetry(state))` guard in
// normalize-think-response.ts or the retry budget clamp in
// prepare-think-gateway-call.ts and these tests fail.
describe("post-runaway cascade break (HIL R4D)", () => {
  const thinkingLocalContext: KernelContext = {
    ...context,
    input: { task: "Do a task", availableToolSchemas: [], providerName: "ollama", modelId: "qwen3:4b" },
    profile: { ...CONTEXT_PROFILES["local"], thinkingModel: true },
  } as KernelContext;

  async function thinkScripted(
    state: KernelState,
    events: readonly StreamEvent[],
    ctx: KernelContext = thinkingLocalContext,
  ) {
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "" }]);
    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          requests.push(req);
          return Effect.succeed(Stream.fromIterable(events));
        },
        getModelConfig: () =>
          Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen3:4b" })),
      }),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(captured, (xs) => [...xs, ev]));
        const result = yield* handleThinking(state, ctx);
        const allEvents = yield* Ref.get(captured);
        const guards = allEvents.flatMap((e) =>
          e._tag === "GuardFiredEmitted" && e.guard === "runaway_recovery" ? [e] : [],
        );
        return { result, requests, guards };
      }).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
  }

  it("thinkingRunawayRetryBudget drops the +6000 thinking allowance with a 2048 floor, never raising smaller caps", () => {
    expect(THINKING_RUNAWAY_RETRY_BUDGET_FLOOR).toBe(2048);
    expect(thinkingRunawayRetryBudget(7200, 1200)).toBe(2048); // local thinking
    expect(thinkingRunawayRetryBudget(8000, 2000)).toBe(2048); // mid thinking
    expect(thinkingRunawayRetryBudget(9000, 3000)).toBe(3000); // large thinking
    expect(thinkingRunawayRetryBudget(10000, 4000)).toBe(4000); // frontier thinking
    expect(thinkingRunawayRetryBudget(1200, 1200)).toBe(1200); // non-thinking local (never raised)
    expect(thinkingRunawayRetryBudget(undefined, undefined)).toBeUndefined(); // provider-default
  });

  it("3-call cascade (prose content-runaway): bounds retry budget, suppresses 4x escalation, emits runaway_recovery:block, and exhausts cleanly", async () => {
    const runawayEvents: StreamEvent[] = [
      { type: "thinking_delta", thinking: LONG_THINKING },
      { type: "content_complete", content: "", stopReason: "max_tokens", thinking: LONG_THINKING },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 7200, totalTokens: 7210, estimatedCost: 0 } },
    ];
    const proseRunaway = "Step 1: let me analyze every detail at length... ".repeat(80);
    const contentRunawayEvents: StreamEvent[] = [
      { type: "text_delta", text: proseRunaway },
      { type: "content_complete", content: proseRunaway, stopReason: "max_tokens" },
      { type: "usage", usage: { inputTokens: 20, outputTokens: 2048, totalTokens: 2068, estimatedCost: 0 } },
    ];

    // Call 1: initial thinking runaway at full 7200 budget
    const call1 = await thinkScripted(makeState(), runawayEvents);
    expect(call1.requests[0]!.maxTokens).toBe(7200);
    expect(call1.requests[0]!.thinking).toBeUndefined();
    expect(call1.result.maxOutputTokensOverride).toBeUndefined();
    expect(call1.result.maxOutputTokensRecoveryCount).toBe(1);
    expect(isThinkingRunawayRetry(call1.result)).toBe(true);

    // Call 2 (recovery succeeds): keeps thinking:false and 2048 budget
    const recoveredEvents: StreamEvent[] = [
      { type: "text_delta", text: "FINAL ANSWER: done" },
      { type: "content_complete", content: "FINAL ANSWER: done", stopReason: "end_turn" },
      { type: "usage", usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42, estimatedCost: 0 } },
    ];
    const call2Ok = await thinkScripted(call1.result, recoveredEvents);
    expect(call2Ok.requests[0]!.thinking).toBe(false);
    expect(call2Ok.requests[0]!.maxTokens).toBe(2048);
    expect(call2Ok.result.maxOutputTokensOverride).toBeUndefined();
    expect(call2Ok.result.maxOutputTokensRecoveryCount).toBeUndefined();

    // Call 2 (exhaustion): retry runs with thinking:false and bounded 2048 budget;
    // hitting max_tokens with 0-tool prose fails fast cleanly with terminatedBy: "thinking_runaway".
    const call2Fail = await thinkScripted(call1.result, contentRunawayEvents);
    expect(call2Fail.requests[0]!.thinking).toBe(false);
    expect(call2Fail.requests[0]!.maxTokens).toBe(2048);
    expect(call2Fail.result.maxOutputTokensOverride).toBeUndefined();
    expect(call2Fail.result.status).toBe("failed");
    expect(call2Fail.result.error).toContain("thinking runaway");
    expect(call2Fail.result.meta.terminatedBy).toBe("thinking_runaway");
    expect(deriveTerminatedBy(call2Fail.result)).toEqual({
      terminatedBy: "guard_stop",
      rawTerminatedBy: "thinking_runaway",
    });
    expect(deriveTerminatedBy(call2Fail.result).terminatedBy).not.toBe("max_iterations");

    const terminalDecisions = await Effect.runPromise(
      Effect.gen(function* () {
        const captured = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(captured, (xs) => [...xs, ev]));
        yield* emitTerminalDecision({ state: call2Fail.result, taskId: call2Fail.result.taskId });
        return (yield* Ref.get(captured)).flatMap((e) =>
          e._tag === "GuardFiredEmitted" && e.guard === "terminal_decision" ? [e] : [],
        );
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(terminalDecisions).toHaveLength(1);
    expect(terminalDecisions[0]).toMatchObject({
      guard: "terminal_decision",
      outcome: "terminate",
      reason: "thinking_runaway",
      metadata: {
        terminatedBy: "thinking_runaway",
        status: "failed",
        finalStatus: "failed",
      },
    });
    expect(call2Fail.guards).toHaveLength(1);
    expect(call2Fail.guards[0]).toMatchObject({
      guard: "runaway_recovery",
      outcome: "block",
      reason: "post-runaway-no-escalate",
      metadata: {
        cause: "post-runaway-no-escalate",
        contentChars: proseRunaway.length,
        toolCallCount: 0,
        outputTokens: 2048,
        recoveryCount: 1,
        exhausted: true,
      },
    });
  });

  it("cut-off tool call on post-runaway retry: suppresses 4x escalation and injects cut-off guidance", async () => {
    const runawayEvents: StreamEvent[] = [
      { type: "thinking_delta", thinking: LONG_THINKING },
      { type: "content_complete", content: "", stopReason: "max_tokens", thinking: LONG_THINKING },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 7200, totalTokens: 7210, estimatedCost: 0 } },
    ];
    const cutOffToolEvents: StreamEvent[] = [
      { type: "text_delta", text: "Writing the report now" },
      { type: "tool_use_start", id: "call-1", name: "file-write" },
      { type: "tool_use_delta", input: "{\"path\":\"out.md\",\"content\":\"partial..." },
      { type: "content_complete", content: "Writing the report now", stopReason: "max_tokens" },
      { type: "usage", usage: { inputTokens: 20, outputTokens: 2048, totalTokens: 2068, estimatedCost: 0 } },
    ];

    const call1 = await thinkScripted(makeState(), runawayEvents);
    const call2 = await thinkScripted(call1.result, cutOffToolEvents);

    expect(call2.requests[0]!.thinking).toBe(false);
    expect(call2.requests[0]!.maxTokens).toBe(2048);
    expect(call2.result.maxOutputTokensOverride).toBeUndefined();
    expect(call2.result.status).not.toBe("failed");
    expect(call2.result.maxOutputTokensRecoveryCount).toBe(2);
    expect(call2.result.pendingGuidance?.errorRecovery).toContain("file-write");
    expect(call2.result.pendingGuidance?.errorRecovery).toContain("2048");
    expect(call2.result.messages[call2.result.messages.length - 1]).toMatchObject({
      role: "user",
      content: POST_RUNAWAY_TRUNCATION_MESSAGE,
    });
    expect(isThinkingRunawayRetry(call2.result)).toBe(true);
    expect(call2.guards).toHaveLength(1);
    expect(call2.guards[0]).toMatchObject({
      guard: "runaway_recovery",
      outcome: "block",
      reason: "post-runaway-no-escalate",
      metadata: {
        cause: "post-runaway-no-escalate",
        toolCallCount: 1,
        outputTokens: 2048,
        recoveryCount: 1,
        exhausted: false,
      },
    });
  });
});

// RC-1: iter-0 thinking blowout on tool-using tasks must preserve systemPrompt,
// deliver terse action-first trailing recovery guidance via pendingGuidance,
// allow a valid tool call on the recovery turn to continue cleanly, and still
// terminate cleanly within bounds when the model persists without calling tools.
describe("RC-1 — iter-0 thinking runaway tool-first recovery", () => {
  const TOOL_FIRST_TEXT =
    "Thinking budget exhausted. Do not outline or explain steps in prose — call your first tool directly now.";
  const BASE_SYSTEM = "You are a precise file-analysis agent.";
  const toolContext: KernelContext = {
    ...context,
    input: {
      task: "Read pricing.txt and summarize it",
      systemPrompt: BASE_SYSTEM,
      availableToolSchemas: [
        {
          name: "file-read",
          description: "Read a file",
          parameters: [{ name: "path", type: "string", description: "file path", required: true }],
        },
      ],
      providerName: "ollama",
      modelId: "qwen3:4b",
    },
    profile: { ...CONTEXT_PROFILES["local"], thinkingModel: true },
    toolCallingDriver: new NativeFCDriver(),
  } as KernelContext;

  async function thinkOnce(state: KernelState, events: readonly StreamEvent[]) {
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "" }]);
    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          requests.push(req);
          return Effect.succeed(Stream.fromIterable(events));
        },
        getModelConfig: () =>
          Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen3:4b" })),
      }),
    );
    const result = await Effect.runPromise(
      handleThinking(state, toolContext).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
    return { result, requests };
  }

  const runawayEvents: StreamEvent[] = [
    { type: "thinking_delta", thinking: LONG_THINKING },
    { type: "content_complete", content: "", stopReason: "max_tokens", thinking: LONG_THINKING },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 7200, totalTokens: 7210, estimatedCost: 0 } },
  ];

  it("iter-0 thinking blowout preserves systemPrompt and delivers terse tool-first recovery guidance", async () => {
    const call1 = await thinkOnce(makeState(), runawayEvents);
    expect(call1.requests).toHaveLength(1);
    const sys1 = call1.requests[0]!.systemPrompt ?? "";
    expect(sys1).toContain(BASE_SYSTEM);
    expect(call1.result.meta.lastSystemPrompt).toBe(sys1);
    expect(call1.result.pendingGuidance?.errorRecovery).toBe(TOOL_FIRST_TEXT);
    expect(call1.result.iteration).toBe(0);
    expect(isThinkingRunawayRetry(call1.result)).toBe(true);

    // Recovery turn must keep the exact same systemPrompt, turn thinking off,
    // and deliver the tool-first guidance in the trailing request-only message.
    const toolCallEvents: StreamEvent[] = [
      { type: "tool_use_start", id: "call-1", name: "file-read" },
      { type: "tool_use_delta", input: "{\"path\":\"pricing.txt\"}" },
      { type: "content_complete", content: "", stopReason: "tool_use" },
      { type: "usage", usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50, estimatedCost: 0 } },
    ];
    const call2 = await thinkOnce(call1.result, toolCallEvents);
    expect(call2.requests).toHaveLength(1);
    expect(call2.requests[0]!.systemPrompt).toBe(sys1);
    expect(call2.requests[0]!.thinking).toBe(false);
    const tailMsg = call2.requests[0]!.messages[call2.requests[0]!.messages.length - 1];
    expect(typeof tailMsg?.content === "string" ? tailMsg.content : "").toContain(TOOL_FIRST_TEXT);
  });

  it("recovery turn emitting a valid tool call continues cleanly into acting", async () => {
    const call1 = await thinkOnce(makeState(), runawayEvents);
    const toolCallEvents: StreamEvent[] = [
      { type: "tool_use_start", id: "call-1", name: "file-read" },
      { type: "tool_use_delta", input: "{\"path\":\"pricing.txt\"}" },
      { type: "content_complete", content: "", stopReason: "tool_use" },
      { type: "usage", usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50, estimatedCost: 0 } },
    ];
    const call2 = await thinkOnce(call1.result, toolCallEvents);
    expect(call2.result.status).toBe("acting");
    expect(call2.result.meta.pendingNativeToolCalls?.map((c) => c.name)).toEqual(["file-read"]);
    expect(call2.result.maxOutputTokensRecoveryCount).toBeUndefined();
    expect(call2.result.maxOutputTokensOverride).toBeUndefined();
    expect(call2.result.iteration).toBe(0);
    expect(call2.result.pendingGuidance?.errorRecovery).toBeUndefined();
  });

  it("persistent non-tool failure after recovery terminates cleanly within bounds", async () => {
    const proseRunaway = "First I will plan out all the steps in prose... ".repeat(60);
    const proseTruncatedEvents: StreamEvent[] = [
      { type: "text_delta", text: proseRunaway },
      { type: "content_complete", content: proseRunaway, stopReason: "max_tokens" },
      { type: "usage", usage: { inputTokens: 20, outputTokens: 2048, totalTokens: 2068, estimatedCost: 0 } },
    ];

    const call1 = await thinkOnce(makeState(), runawayEvents);
    expect(call1.result.pendingGuidance?.errorRecovery).toBe(TOOL_FIRST_TEXT);

    const call2 = await thinkOnce(call1.result, proseTruncatedEvents);
    expect(call2.result.status).toBe("failed");
    expect(call2.result.error).toContain("thinking runaway");
    expect(call2.result.meta.terminatedBy).toBe("thinking_runaway");
    expect(call2.result.maxOutputTokensOverride).toBeUndefined();
  });
});

// W6b-A: 0-tool thinking-runaway retries force toolChoice: "required" when active
// non-text-parse tools exist and params.toolChoice is unset; omit otherwise.
describe("W6b-A — forced toolChoice on 0-tool thinking-runaway retry", () => {
  const sampleTools = [
    {
      name: "file-read",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  ];
  const baseH = resolveHarnessConfig();

  async function captureRequest(opts: {
    state: KernelState;
    driver: KernelContext["toolCallingDriver"];
    llmTools?: typeof sampleTools;
    toolChoice?: CompletionRequest["toolChoice"];
  }): Promise<CompletionRequest> {
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "" }]);
    const events: StreamEvent[] = [
      { type: "content_complete", content: "", stopReason: "end_turn" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 } },
    ];
    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          requests.push(req);
          return Effect.succeed(Stream.fromIterable(events));
        },
      }),
    );
    const ctx: KernelContext = {
      ...context,
      input: { task: "Read pricing.txt", availableToolSchemas: [], providerName: "ollama", modelId: "qwen3:4b" },
      profile: { ...CONTEXT_PROFILES["local"], thinkingModel: true },
      toolCallingDriver: opts.driver,
    } as KernelContext;

    await Effect.runPromise(
      Effect.gen(function* () {
        const prepared = yield* prepareThinkGatewayCall({
          state: opts.state,
          context: ctx,
          h: baseH,
          llmTools: opts.llmTools ?? sampleTools,
          systemPromptWithDriver: "You are a helpful agent.",
          messagesForRequest: [{ role: "user", content: THINKING_RUNAWAY_MESSAGE }],
          ...(opts.toolChoice !== undefined ? { toolChoice: opts.toolChoice } : {}),
        });
        const stream = yield* prepared.llmStreamEffect;
        yield* Stream.runDrain(stream);
      }).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
    expect(requests).toHaveLength(1);
    return requests[0]!;
  }

  const runawayRetryState = () =>
    makeState({
      messages: [{ role: "user", content: THINKING_RUNAWAY_MESSAGE }],
      maxOutputTokensRecoveryCount: 1,
    });

  it("sets toolChoice: 'required' on 0-tool runaway retry with active NativeFC tools", async () => {
    const req = await captureRequest({
      state: runawayRetryState(),
      driver: new NativeFCDriver(),
    });
    expect(req.thinking).toBe(false);
    expect(req.toolChoice).toBe("required");
  });

  it("sets toolChoice: 'required' after 1 failed tool call (0 OK) while preserving systemPrompt and promptPrefixHash", async () => {
    const failedToolState = makeState({
      messages: [{ role: "user", content: THINKING_RUNAWAY_MESSAGE }],
      maxOutputTokensRecoveryCount: 1,
      toolsUsed: new Set(["shell-execute"]),
      steps: [
        makeStep("action", "shell-execute({\"command\":\"ls\"})"),
        makeStep("observation", "command failed with exit code 1", {
          observationResult: {
            success: false,
            toolName: "shell-execute",
            displayText: "command failed with exit code 1",
            category: "error",
            resultKind: "error",
            preserveOnCompaction: false,
            trustLevel: "untrusted",
          },
        }),
      ],
    });
    expect(hasSuccessfulToolCall(failedToolState)).toBe(false);

    const baselineReq = await captureRequest({
      state: makeState(),
      driver: new NativeFCDriver(),
    });
    const retryReq = await captureRequest({
      state: failedToolState,
      driver: new NativeFCDriver(),
    });
    expect(retryReq.thinking).toBe(false);
    expect(retryReq.toolChoice).toBe("required");
    expect(retryReq.systemPrompt).toBe(baselineReq.systemPrompt);
    expect(hashPromptPrefix(retryReq.systemPrompt)).toBe(hashPromptPrefix(baselineReq.systemPrompt));
  });

  it("sets toolChoice: 'required' when only meta/discovery tools (e.g. load_mcp_server) have succeeded", async () => {
    const metaTools = ["load_mcp_server", "discover-tools", "activate-skill", "recall", "brief", "find", "todo"] as const;
    for (const toolName of metaTools) {
      const metaOnlyState = makeState({
        messages: [{ role: "user", content: THINKING_RUNAWAY_MESSAGE }],
        maxOutputTokensRecoveryCount: 1,
        toolsUsed: new Set([toolName]),
        steps: [
          makeStep("action", `${toolName}({})`),
          makeStep("observation", JSON.stringify({ ok: true, alreadyLoaded: true }), {
            observationResult: {
              success: true,
              toolName,
              displayText: "ok",
              category: toolName,
              resultKind: "data",
              preserveOnCompaction: false,
              trustLevel: "untrusted",
            },
          }),
        ],
      });
      const req = await captureRequest({
        state: metaOnlyState,
        driver: new NativeFCDriver(),
      });
      expect(req.thinking).toBe(false);
      expect(req.toolChoice).toBe("required");
    }
  });

  it("omits toolChoice when >=1 OK tool call has succeeded (leaves synthesis untouched)", async () => {
    const okToolState = makeState({
      messages: [{ role: "user", content: THINKING_RUNAWAY_MESSAGE }],
      maxOutputTokensRecoveryCount: 1,
      toolsUsed: new Set(["file-read"]),
      steps: [
        makeStep("action", "file-read({\"path\":\"pricing.txt\"})"),
        makeStep("observation", "Basic: $10/mo", {
          observationResult: {
            success: true,
            toolName: "file-read",
            displayText: "Basic: $10/mo",
            category: "file-read",
            resultKind: "data",
            preserveOnCompaction: false,
            trustLevel: "untrusted",
          },
        }),
      ],
    });
    expect(hasSuccessfulToolCall(okToolState)).toBe(true);

    const req = await captureRequest({
      state: okToolState,
      driver: new NativeFCDriver(),
    });
    expect(req.thinking).toBe(false);
    expect(req.toolChoice).toBeUndefined();
  });

  it("omits toolChoice when wireTools is empty", async () => {
    const req = await captureRequest({
      state: runawayRetryState(),
      driver: new NativeFCDriver(),
      llmTools: [],
    });
    expect(req.thinking).toBe(false);
    expect(req.toolChoice).toBeUndefined();
  });

  it("omits toolChoice when text-parse driver is active", async () => {
    const req = await captureRequest({
      state: runawayRetryState(),
      driver: new TextParseDriver(),
    });
    expect(req.thinking).toBe(false);
    expect(req.toolChoice).toBeUndefined();
  });

  it("preserves caller-supplied params.toolChoice when already set", async () => {
    const req = await captureRequest({
      state: runawayRetryState(),
      driver: new NativeFCDriver(),
      toolChoice: "auto",
    });
    expect(req.thinking).toBe(false);
    expect(req.toolChoice).toBe("auto");
  });
});

describe("max_tokens empty-output recovery (stopReason='max_tokens', empty content, empty thinking, empty toolCalls)", () => {
  it("recovers cleanly in 1 terse retry with thinking=false when provider returns max_tokens + empty output, and fails cleanly if retry also empties", async () => {
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ text: "" }]);
    let callIdx = 0;
    const emptyMaxTokensEvents: StreamEvent[] = [
      { type: "content_complete", content: "", stopReason: "max_tokens" },
      { type: "usage", usage: { inputTokens: 100, outputTokens: 2048, totalTokens: 2148, estimatedCost: 0 } },
    ];
    const cleanReplyEvents: StreamEvent[] = [
      { type: "text_delta", text: "Final concise answer: 42." },
      { type: "content_complete", content: "Final concise answer: 42.", stopReason: "end_turn" },
      { type: "usage", usage: { inputTokens: 120, outputTokens: 12, totalTokens: 132, estimatedCost: 0 } },
    ];

    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          requests.push(req);
          callIdx += 1;
          return Effect.succeed(Stream.fromIterable(callIdx === 1 ? emptyMaxTokensEvents : cleanReplyEvents));
        },
        getModelConfig: () => Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen3:4b" })),
      }),
    );

    const turn1 = await Effect.runPromise(
      handleThinking(makeState(), context).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
    expect(turn1.status).toBe("thinking");
    expect(turn1.maxOutputTokensOverride).toBeUndefined();
    expect(turn1.maxOutputTokensRecoveryCount).toBe(1);
    expect(isThinkingRunawayRetry(turn1)).toBe(true);

    const turn2 = await Effect.runPromise(
      handleThinking(turn1, context).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]!.thinking).toBe(false);
    expect(turn2.status).toBe("done");
    expect(turn2.output).toContain("42");
    expect(turn2.maxOutputTokensRecoveryCount).toBeUndefined();

    // If the retry ALSO returns empty max_tokens, fail cleanly without hanging or escalating.
    const alwaysEmptyLayer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: () => Effect.succeed(Stream.fromIterable(emptyMaxTokensEvents)),
        getModelConfig: () => Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen3:4b" })),
      }),
    );
    const failedTurn2 = await Effect.runPromise(
      handleThinking(turn1, context).pipe(Effect.provide(Layer.mergeAll(alwaysEmptyLayer, EventBusLive))),
    );
    expect(failedTurn2.status).toBe("failed");
    expect(failedTurn2.meta.terminatedBy).toBe("thinking_runaway");
    expect(failedTurn2.maxOutputTokensOverride).toBeUndefined();
  });
});
