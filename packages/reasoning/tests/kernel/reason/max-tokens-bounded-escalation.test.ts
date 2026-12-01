// Run: bun test packages/reasoning/tests/kernel/reason/max-tokens-bounded-escalation.test.ts --timeout 20000
//
// N4 (coding spike 2026-11-30, wiki/Research/Harness-Reports/2026-11-30-coding-agent-spike.md),
// trace 01M8QKF4925NV5QTXJV377ZDMW (qwen2.5-coder:7b, t2 r2): the first think call
// stopped at max_tokens with maxTokens 1200. Stage-1 recovery set the override to a
// flat 64_000, the head-truncation guard clamped it to the room left in num_ctx
// (32090), and the follow-up produced 13,521 tokens of one block repeated, which
// passed all 11 verifier checks and shipped as the 46 KB final answer.
//
// Two pins, zero-token:
//  1. One truncation grows the output budget by a bounded factor of the cap that
//     truncated (escalatedOutputBudget), not to nearly the whole context.
//  2. A reply that is degenerate repetition is rejected by the terminal verifier,
//     so it never ships as the run's answer.
//
// RED-ON-CUT (proven 2026-11-30, each restored):
//  - normalize-think-response.ts: Stage 1 back to `maxOutputTokensOverride: 64_000`
//    -> the "follow-up call" and "stage 1" pins fail (4800 expected, 32090 / 64000 received).
//  - verifier.ts: drop the output-not-degenerate-repetition check
//    -> the verifier pin and the end-to-end pin fail.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import {
  LLMService,
  TestLLMService,
  TestLLMServiceLayer,
  type CompletionRequest,
  type StreamEvent,
} from "@reactive-agents/llm-provider";
import { EventBusLive } from "@reactive-agents/core";
import { TextParseDriver } from "@reactive-agents/tools";
import { handleThinking } from "../../../src/kernel/capabilities/reason/think.js";
import { noopHooks, type KernelContext, type KernelInput, type KernelRunOptions, type KernelState } from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import { NO_TOOL_EVIDENCE } from "../../../src/kernel/capabilities/verify/requirement-state.js";
import {
  escalatedOutputBudget,
  MAX_TOKENS_ESCALATION_CEILING,
  MAX_TOKENS_ESCALATION_FACTOR,
} from "../../../src/kernel/llm-gateway.js";
import { detectDegenerateRepetition } from "../../../src/kernel/capabilities/verify/degenerate-repetition.js";
import { defaultVerifier } from "../../../src/kernel/capabilities/verify/verifier.js";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../../src/kernel/loop/run-pass.js";

// The block qwen2.5-coder:7b repeated until the 46 KB answer (copied from the trace's
// run-completed.output; the loop is one file-read + one file-write, forever).
const SPIKE_BLOCK = [
  "<tool_use>",
  "tool: file-read",
  "path: tests/strings.test.ts",
  "encoding: utf-8",
  "</tool_use>",
  "",
  "<tool_use>",
  "tool: file-write",
  "path: tests/strings.test.ts",
  `content: "import { truncate } from './strings';\\n\\ndescribe('truncate function', () => {\\n  it('should return the string unchanged if it has at most max characters', () => {\\n    expect(truncate('hello', 5)).toBe('hello');\\n  });\\n\\n  it('should return the first max-1 characters followed by an ellipsis if it has more than max characters', () => {\\n    expect(truncate('hello world', 5)).toBe('hell…');\\n  });\\n});\\n"`,
  "encoding: utf-8",
  "</tool_use>",
  "",
  "",
].join("\n");
const SPIKE_PREFIX = [
  "<tool_use>",
  "tool: file-read",
  "path: src/strings.ts",
  "encoding: utf-8",
  "</tool_use>",
  "",
  "",
].join("\n");
const SPIKE_ANSWER = SPIKE_PREFIX + SPIKE_BLOCK.repeat(70);

function makeState(overrides: Partial<KernelState> = {}): KernelState {
  return {
    taskId: "n4-max-tokens",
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
    meta: { maxIterations: 8 },
    controllerDecisionLog: [],
    messages: [],
    evidence: NO_TOOL_EVIDENCE,
    ...overrides,
  } as KernelState;
}

// The spike's wire: Ollama, local tier (think budget 1200), num_ctx 32768.
const context: KernelContext = {
  input: { task: "Add truncate(s, max) to src/strings.ts and test it.", availableToolSchemas: [], providerName: "ollama" },
  profile: CONTEXT_PROFILES["local"],
  compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
  toolService: { _tag: "None" },
  hooks: noopHooks,
  toolCallingDriver: new TextParseDriver(),
} as KernelContext;

/** Every call stops on max_tokens at the requested cap, like the spike's first call. */
async function thinkRecording(state: KernelState) {
  const requests: CompletionRequest[] = [];
  const base = TestLLMService([{ text: "" }]);
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      stream: (req: CompletionRequest) => {
        requests.push(req);
        const cap = req.maxTokens ?? 0;
        const events: StreamEvent[] = [
          { type: "text_delta", text: SPIKE_ANSWER.slice(0, 4075) },
          { type: "content_complete", content: SPIKE_ANSWER.slice(0, 4075), stopReason: "max_tokens" },
          { type: "usage", usage: { inputTokens: 564, outputTokens: cap, totalTokens: 564 + cap, estimatedCost: 0 } },
        ];
        return Effect.succeed(Stream.fromIterable(events));
      },
      getModelConfig: () => Effect.map(base.getModelConfig(), (c) => ({ ...c, provider: "ollama" as const, model: "qwen2.5-coder:7b" })),
    }),
  );
  const result = await Effect.runPromise(
    handleThinking(state, context).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
  );
  return { result, requests };
}

describe("N4 pin 1: a max_tokens stop grows the output budget by a bounded factor", () => {
  it("the spike's follow-up call: 1200 -> 4800, not ~the whole context (32090)", async () => {
    const first = await thinkRecording(makeState());
    expect(first.requests[0]!.maxTokens).toBe(1200);
    expect(first.result.status).not.toBe("failed");
    expect(first.result.maxOutputTokensOverride).toBe(1200 * MAX_TOKENS_ESCALATION_FACTOR);

    const followUp = await thinkRecording(first.result);
    expect(followUp.requests).toHaveLength(1);
    expect(followUp.requests[0]!.maxTokens).toBe(4800);
  });

  it("a second truncation does not escalate again (Stage 2 keeps the bounded budget)", async () => {
    const first = await thinkRecording(makeState());
    const second = await thinkRecording(first.result);
    const third = await thinkRecording(second.result);
    expect(second.result.maxOutputTokensOverride).toBe(4800);
    expect(third.requests[0]!.maxTokens).toBe(4800);
  });

  it("escalatedOutputBudget: factor x the truncating cap, never above the ceiling, sane on unknown", () => {
    expect(escalatedOutputBudget(1200)).toBe(4800);
    expect(escalatedOutputBudget(4000)).toBe(16_000);
    expect(escalatedOutputBudget(40_000)).toBe(MAX_TOKENS_ESCALATION_CEILING);
    // Nothing known about the cap: fall back to the ceiling (the pre-N4 value).
    expect(escalatedOutputBudget(0)).toBe(MAX_TOKENS_ESCALATION_CEILING);
  });
});

describe("N4 pin 2: degenerate repetition is never the final answer", () => {
  it("detects the spike's 46 KB answer", () => {
    const r = detectDegenerateRepetition(SPIKE_ANSWER);
    expect(r.degenerate).toBe(true);
    expect(r.repeatedShare).toBeGreaterThan(0.9);
  });

  it("CONTROL: short repetition, a long distinct JSON array, and long prose are not degenerate", () => {
    expect(detectDegenerateRepetition(SPIKE_BLOCK.repeat(3)).degenerate).toBe(false);
    const records = Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item-${i}`, price: (i * 37) % 101, ok: i % 3 === 0 }));
    expect(detectDegenerateRepetition(JSON.stringify(records, null, 2)).degenerate).toBe(false);
    const prose = Array.from({ length: 120 }, (_, i) => `Step ${i}: the parser reads token ${i * 7} and records offset ${i * 13} before moving on.`).join("\n");
    expect(detectDegenerateRepetition(prose).degenerate).toBe(false);
  });

  it("the terminal verifier rejects it", () => {
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: SPIKE_ANSWER,
      actionSuccess: true,
      task: "Add truncate(s, max) to src/strings.ts and test it.",
      priorSteps: [],
      terminal: true,
      toolsUsed: new Set(),
    });
    const check = r.checks.find((c) => c.name === "output-not-degenerate-repetition");
    expect(check?.passed).toBe(false);
    expect(check?.severity).toBe("reject");
    expect(r.verified).toBe(false);
  });

  // Without the check this run ends `done` / authority `model-final` with the loop
  // as its output after one call — the spike's shape (proven by cut 2026-11-30).
  it("end to end: a one-call answer that loops a sentence ends failed, not delivered", async () => {
    const loop = "truncate(s, max) returns s unchanged when s has at most max characters; otherwise it returns the first max-1 characters followed by an ellipsis.\n".repeat(60);
    const opts: KernelRunOptions = { maxIterations: 4, strategy: "reactive", kernelType: "react", taskId: "n4-e2e", modelId: "llama3.2:3b" };
    const tools = mockToolServiceLayer({});
    const state = await Effect.runPromise(
      runPass(reactKernel, { task: "Explain what truncate(s, max) should do.", availableToolSchemas: [], contextProfile: { tier: "local" } } as KernelInput, opts).pipe(
        Effect.provide(Layer.mergeAll(TestLLMServiceLayer([{ text: loop }, { text: loop }, { text: loop }, { text: loop }, { text: loop }]), tools, EventBusLive)),
      ),
    ).then((p) => p.state);
    expect(state.status).toBe("failed");
    expect(String(state.error)).toContain("output-not-degenerate-repetition");
    expect(String(state.output ?? "")).not.toContain(loop.slice(0, 400));
  });
});
