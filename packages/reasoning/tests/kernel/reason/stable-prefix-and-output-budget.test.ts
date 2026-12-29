// Run: bun test packages/reasoning/tests/kernel/reason/stable-prefix-and-output-budget.test.ts --timeout 20000
//
// GH #355 (Haiku prompt cache never read): the automatic cache breakpoint landed
// on the request-only guidance tail, which changes every iteration, so every call
// wrote the whole input. The think call now tells the provider how many leading
// messages are stable (`CompletionRequest.stableMessageCount`), so the provider
// can put the cache boundary on the last stable message.
//
// GH #357 (Haiku dies on `stop_reason=max_tokens` with no content): the provider
// fails such a call with `LLMOutputBudgetExhaustedError`. The think call raises
// the budget once per run (Stage-1 mechanism); a second exhaustion ends the run
// with errorClass "output-budget-exhausted". The `mid` think budget (2000) was
// the number that truncated: hosted APIs now reserve the thinking headroom.
//
// RED-ON-CUT: in think-call-recovery.ts remove the `outputBudgetExhaustionOf`
// branch -> the recovery pin fails (one request, run failed with the wrong class
// path); in prepare-think-gateway-call.ts drop `stableMessageCount` from the
// gateway request -> the stable-prefix pins fail; in llm-gateway.ts make
// `reservesThinkingHeadroom` return `thinkingModel === true` -> the hosted pins fail.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref } from "effect";import {
  LLMContextOverflowError,
  LLMOutputBudgetExhaustedError,
  LLMService,
  TestLLMService,
  type CompletionRequest,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, rootContext, type AgentEvent } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { executeReActKernel } from "../../../src/kernel/loop/react-kernel.js";
import { escalatedOutputBudget, reservesThinkingHeadroom, resolveOutputBudget } from "../../../src/kernel/llm-gateway.js";
import { exhaustedBudgetEscalation, outputBudgetExhaustionOf } from "../../../src/kernel/capabilities/reason/think-call-recovery.js";
import { describeLlmFailure, OUTPUT_BUDGET_EXHAUSTED_CLASS } from "../../../src/kernel/utils/llm-failure.js";
import { joinRequestTail, HARNESS_STATUS_LABEL } from "../../../src/kernel/state/guidance-channel.js";
import { toTraceEvent } from "@reactive-agents/trace";
import { makeObservableLLM } from "../../../src/kernel/observable-llm.js";
import { executeReactive } from "../../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../../src/types/config.js";
import { provideTestEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import type { LLMMessage } from "@reactive-agents/llm-provider";

const exhausted = (maxTokens = 2000, outputTokens = 2000) =>
  new LLMOutputBudgetExhaustedError({
    message: "Anthropic stopped at max_tokens before any content",
    provider: "anthropic",
    stopReason: "max_tokens",
    maxTokens,
    outputTokens,
  });

/**
 * One kernel run. The first `failures` stream calls fail with the output-budget
 * error; later ones answer. A scripted blocked tool call keeps the run going
 * for several iterations (each one a think call) when `iterations > 1`.
 */
async function run(opts: {
  /** The first N stream calls fail. */
  readonly failures?: number;
  /** Stream calls (0-based) that fail, instead of the first N. */
  readonly failAt?: readonly number[];
  readonly failWith?: "exhausted" | "overflow";
  readonly providerName?: string;
  readonly iterations?: number;
  readonly requiredTools?: readonly string[];
}) {
  const requests: CompletionRequest[] = [];
  const failsAt = (n: number): boolean => (opts.failAt !== undefined ? opts.failAt.includes(n) : n < (opts.failures ?? 0));
  const failure = (req: CompletionRequest) =>
    opts.failWith === "overflow"
      ? new LLMContextOverflowError({ message: "prompt is too long: 9000 tokens > 8000 maximum", tokenCount: 9000, maxTokens: 8000, errorClass: "context_overflow" })
      : exhausted(req.maxTokens ?? 2000, req.maxTokens ?? 2000);
  const base = TestLLMService([
    opts.iterations !== undefined && opts.iterations > 1
      ? { match: "Task:", toolCall: { name: "signal/send_message_to_user", args: { recipient: "+123", message: "hi" } } }
      : { match: "Task:", text: "FINAL ANSWER: done" },
  ]);
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      stream: (req: CompletionRequest) => {
        const n = requests.length;
        requests.push(req);
        return failsAt(n) ? Effect.fail(failure(req)) : base.stream(req);
      },
    }),
  );
  const program = Effect.gen(function* () {
    const events = yield* Ref.make<AgentEvent[]>([]);
    const bus = yield* EventBus;
    yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
    const result = yield* executeReActKernel({
      task: "Answer the question",
      maxIterations: opts.iterations ?? 3,
      ...(opts.iterations !== undefined && opts.iterations > 1 ? { blockedTools: ["signal/send_message_to_user"] } : {}),
      ...(opts.requiredTools !== undefined ? { requiredTools: opts.requiredTools } : {}),
      ...(opts.providerName !== undefined ? { providerName: opts.providerName } : {}),
    });
    const signals = (yield* Ref.get(events)).flatMap((e) =>
      e._tag === "HarnessSignalInjectedEmitted" && e.origin === "llm-recovery" ? [e] : [],
    );
    return { result, signals };
  }).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive)), withRunScope(rootContext("budget-run", "agent")));
  const { result, signals } = await Effect.runPromise(program);
  return { result, signals, requests };
}

describe("stable prefix: joinRequestTail reports the messages the tail leaves untouched", () => {
  const thread: LLMMessage[] = [
    { role: "user", content: "task" },
    { role: "assistant", content: "thinking" },
    { role: "user", content: "observation" },
  ];
  const guidance: LLMMessage = { role: "user", content: `${HARNESS_STATUS_LABEL}\nGuidance: keep going` };

  it("unfolded: the whole thread is stable (the tail is appended after it)", () => {
    const out = joinRequestTail(thread, [guidance]);
    expect(out.folded).toBe(false);
    expect(out.stable).toBe(thread.length);
    expect(out.messages.slice(0, out.stable)).toEqual(thread);
    expect(out.messages).toHaveLength(thread.length + 1);
  });

  it("no tail: the whole thread is stable", () => {
    expect(joinRequestTail(thread, []).stable).toBe(thread.length);
  });

  it("a thread ending with the standing frame: the frame is rewritten each iteration, so it is not stable, with or without a tail", () => {
    const framed: LLMMessage[] = [
      { role: "user", content: "task" },
      { role: "assistant", content: "thinking" },
      { role: "user", content: `${HARNESS_STATUS_LABEL}\nOutstanding requirements: x` },
    ];
    expect(joinRequestTail(framed, []).stable).toBe(2);
    expect(joinRequestTail(framed, [{ role: "user", content: "forced tool line" }]).stable).toBe(2);
  });

  it("a thread ending with the unlabeled goal-only tail: the goal tail is not stable, guidance is appended as its own labelled message", () => {
    const goalOnly: LLMMessage[] = [
      { role: "user", content: "task" },
      { role: "user", content: "Goal: task" },
    ];
    const out = joinRequestTail(goalOnly, [guidance]);
    expect(out.stable).toBe(1);
    expect(out.folded).toBe(false);
    expect(out.messages).toEqual([...goalOnly, guidance]);
    expect(joinRequestTail(goalOnly, []).stable).toBe(1);
  });

  it("folded: the last thread message carries the tail, so it is not stable (thread length - 1)", () => {
    const labelled: LLMMessage[] = [
      { role: "user", content: "task" },
      { role: "user", content: `${HARNESS_STATUS_LABEL}\nOutstanding requirements: x` },
    ];
    const out = joinRequestTail(labelled, [guidance]);
    expect(out.folded).toBe(true);
    expect(out.stable).toBe(labelled.length - 1);
    expect(out.messages).toHaveLength(labelled.length);
    expect(out.messages.slice(0, out.stable)).toEqual(labelled.slice(0, out.stable));
  });
});

describe("stable prefix: the think call sends stableMessageCount", () => {
  it("a later think request carries the thread before the rewritten tail as stable, and that prefix never changes between iterations", async () => {
    const { requests } = await run({ iterations: 4, requiredTools: ["file-read"] });
    expect(requests.length).toBeGreaterThanOrEqual(3);
    // Iteration 0: msg[0] is never mutated by the request tail (the goal line rides in its own trailing message, G7), so msg[0] is stable from Turn 0.
    expect(requests[0]!.messages).toHaveLength(2);
    expect(requests[0]!.stableMessageCount).toBe(1);
    // Later iterations: the trailing labelled frame is the only rewritten message.
    for (const req of requests.slice(1)) {
      expect(req.stableMessageCount).toBe(req.messages.length - 1);
      const tail = req.messages[req.messages.length - 1]!;
      expect(typeof tail.content === "string" && tail.content.startsWith(HARNESS_STATUS_LABEL)).toBe(true);
    }
    // The prefix an earlier call called stable is byte-identical in every later call.
    for (let i = 0; i < requests.length - 1; i++) {
      const n = requests[i]!.stableMessageCount!;
      expect(requests[i + 1]!.messages.slice(0, n)).toEqual(requests[i]!.messages.slice(0, n));
    }
    // The thread grows, so the boundary moves forward.
    expect(requests.at(-1)!.stableMessageCount!).toBeGreaterThan(requests[1]!.stableMessageCount!);
  });

  it("a re-send inside the turn (budget escalation, resample) keeps the same messages and the same stable count", async () => {
    const { requests } = await run({ iterations: 3, failAt: [1] });
    // call 0: iteration 1; call 1: iteration 2 (fails); call 2: iteration 2 re-sent.
    expect(requests[2]!.stableMessageCount).toBeDefined();
    expect(requests[2]!.stableMessageCount).toBe(requests[1]!.stableMessageCount);
    expect(requests[2]!.messages).toEqual(requests[1]!.messages);
  });

  it("the overflow compaction re-send (reprojected thread) states its own stable count", async () => {
    const { requests } = await run({ iterations: 3, failAt: [1], failWith: "overflow", requiredTools: ["file-read"] });
    expect(requests).toHaveLength(4);
    const resent = requests[2]!;
    expect(resent.stableMessageCount).toBe(resent.messages.length - 1);
    const tail = resent.messages[resent.messages.length - 1]!;
    expect(typeof tail.content === "string" && tail.content.startsWith(HARNESS_STATUS_LABEL)).toBe(true);
  });
});

describe("output budget exhausted: one raised budget per run, then a named terminal", () => {
  it("happy path: the first exhaustion is recovered with escalatedOutputBudget(max(outputTokens, maxTokens))", async () => {
    const { result, signals, requests } = await run({ failures: 1 });
    expect(requests).toHaveLength(2);
    expect(result.terminatedBy).not.toBe("llm_error");
    expect(result.output).toContain("done");
    const sent = requests[0]!.maxTokens!;
    expect(requests[1]!.maxTokens).toBe(escalatedOutputBudget(sent));
    expect(signals.map((s) => [s.signalKind, s.metadata?.errorClass, s.metadata?.recovery, s.metadata?.escalatedTo])).toEqual([
      ["redirect", "output-budget-exhausted", "escalate", escalatedOutputBudget(sent)],
    ]);
  });

  it("the second exhaustion in the run ends it: terminatedBy llm_error, errorClass output-budget-exhausted", async () => {
    const { result, signals, requests } = await run({ failures: 2 });
    expect(requests).toHaveLength(2);
    expect(result.terminatedBy).toBe("llm_error");
    expect(signals.map((s) => [s.signalKind, s.metadata?.reason ?? null])).toEqual([
      ["redirect", null],
      ["block", "escalation-spent"],
    ]);
    expect(signals[1]!.metadata).toMatchObject({ errorClass: "output-budget-exhausted", exhausted: true });
  });

  it("the budget is per run, not per turn: an exhaustion after a recovered turn also ends the run", async () => {
    // Fail the first call (recovered), then fail the very next iteration's call as well.
    const requests: CompletionRequest[] = [];
    const base = TestLLMService([{ match: "Task:", toolCall: { name: "signal/send_message_to_user", args: { recipient: "+123", message: "hi" } } }]);
    const layer = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        stream: (req: CompletionRequest) => {
          const n = requests.length;
          requests.push(req);
          // call 0 fails (recovered by call 1); call 2 (the next iteration) fails again.
          return n === 0 || n === 2 ? Effect.fail(exhausted(req.maxTokens ?? 2000, req.maxTokens ?? 2000)) : base.stream(req);
        },
      }),
    );
    const result = await Effect.runPromise(
      executeReActKernel({ task: "Answer the question", maxIterations: 4, blockedTools: ["signal/send_message_to_user"] }).pipe(
        Effect.provide(Layer.mergeAll(layer, EventBusLive)),
        withRunScope(rootContext("budget-run-2", "agent")),
      ),
    );
    expect(result.terminatedBy).toBe("llm_error");
    expect(requests).toHaveLength(3);
  });

  it("the trace names the cause: terminal_decision.errorClass, the outcome's errorClass and the failed llm-exchange's error.class", async () => {
    const alwaysExhausted = Layer.succeed(LLMService, {
      complete: () => Effect.fail(exhausted()),
      stream: () => Effect.fail(exhausted()),
      completeStructured: () => Effect.fail(exhausted()),
      embed: () => Effect.succeed([]),
      countTokens: () => Effect.succeed(0),
      getModelConfig: () => Effect.succeed({ provider: "anthropic", model: "claude-haiku-5-5" }),
      getStructuredOutputCapabilities: () => Effect.succeed({}),
      capabilities: () => Effect.succeed({}),
    } as never);
    const { result, trace } = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
        const result = yield* executeReactive({
          taskDescription: "What is 2 + 2?", taskType: "query", memoryContext: "", availableTools: [],
          availableToolSchemas: [], config: defaultReasoningConfig, maxIterations: 4,
        } as never);
        const raw = yield* Ref.get(events);
        return { result, trace: raw.flatMap((e, i) => { const t = toTraceEvent(e, i); return t ? [t] : []; }) };
      }).pipe(
        Effect.provide(Layer.mergeAll(makeObservableLLM().pipe(Layer.provide(alwaysExhausted)), EventBusLive)),
        provideTestEnvelope,
      ),
    );
    expect(result.status).toBe("failed");
    const td = trace.find((e) => e.kind === "guard-fired" && e.guard === "terminal_decision");
    expect(td?.kind === "guard-fired" && td.metadata).toMatchObject({ authority: "error", terminatedBy: "llm_error", errorClass: "output-budget-exhausted" });
    expect(result.metadata.extensions?.terminalOutcome).toMatchObject({ authority: "error", errorClass: "output-budget-exhausted" });
    const exchanges = trace.flatMap((e) => (e.kind === "llm-exchange" ? [e] : []));
    // The first exhaustion was recovered once (raised budget), the second ended the run.
    expect(exchanges.length).toBeGreaterThanOrEqual(2);
    expect(exchanges.every((e) => e.response.error?.class === "output-budget-exhausted")).toBe(true);
  });

  it("boundary: the escalation is the larger of cap sent and tokens spent, bounded by the ceiling", () => {
    expect(exhaustedBudgetEscalation({ maxTokens: 2000, outputTokens: 2000 })).toBe(escalatedOutputBudget(2000));
    expect(exhaustedBudgetEscalation({ maxTokens: 2000, outputTokens: 2600 })).toBe(escalatedOutputBudget(2600));
    expect(exhaustedBudgetEscalation({ maxTokens: 2600, outputTokens: 0 })).toBe(escalatedOutputBudget(2600));
    expect(exhaustedBudgetEscalation({ maxTokens: 0, outputTokens: 0 })).toBe(escalatedOutputBudget(0));
    expect(exhaustedBudgetEscalation({ maxTokens: 30_000, outputTokens: 30_000 })).toBe(64_000);
  });

  it("only the provider's tag is read as an exhaustion; a bare class and a null cause are not", () => {
    expect(outputBudgetExhaustionOf(exhausted(2000, 1999))).toEqual({ maxTokens: 2000, outputTokens: 1999 });
    expect(outputBudgetExhaustionOf({ _tag: "LLMError", maxTokens: 5 })).toBeUndefined();
    expect(outputBudgetExhaustionOf(null)).toBeUndefined();
    expect(describeLlmFailure(exhausted()).errorClass).toBe(OUTPUT_BUDGET_EXHAUSTED_CLASS);
    expect(describeLlmFailure({ _tag: "LLMError", message: "x" }).errorClass).toBe("LLMError");
  });
});

describe("think budget: a hosted API reserves thinking headroom (GH #357)", () => {
  it("the Haiku-class profile (hosted, tier mid, thinkingModel false) no longer gets the flat 2000", () => {
    const hosted = resolveOutputBudget({ purpose: "think", tier: "mid", thinkingModel: reservesThinkingHeadroom(false, "anthropic") });
    expect(hosted).toBe(8000);
    expect(hosted!).toBeGreaterThan(2000);
  });

  it("local providers are unchanged (Ollama, test stub, unknown provider)", () => {
    for (const provider of ["ollama", "test", undefined, "litellm"]) {
      expect(reservesThinkingHeadroom(false, provider)).toBe(false);
      expect(resolveOutputBudget({ purpose: "think", tier: "local", thinkingModel: reservesThinkingHeadroom(false, provider) })).toBe(1200);
    }
  });

  it("a thinking model keeps its allowance on any provider; no tier's budget is lowered", () => {
    expect(reservesThinkingHeadroom(true, "ollama")).toBe(true);
    for (const tier of ["local", "mid", "large", "frontier"]) {
      for (const provider of ["anthropic", "openai", "gemini", "bedrock", "ollama"]) {
        const before = resolveOutputBudget({ purpose: "think", tier, thinkingModel: false })!;
        const after = resolveOutputBudget({ purpose: "think", tier, thinkingModel: reservesThinkingHeadroom(false, provider) })!;
        expect(after).toBeGreaterThanOrEqual(before);
      }
    }
  });

  it("the request a hosted run sends carries the raised budget; a local run keeps the tier budget", async () => {
    const hosted = await run({ providerName: "anthropic" });
    const local = await run({ providerName: "ollama" });
    // mid tier (2000) + the 6000 thinking allowance, vs. the local tier's 1200 unchanged.
    expect([hosted.requests[0]!.maxTokens, local.requests[0]!.maxTokens]).toEqual([8000, 1200]);
  });
});
