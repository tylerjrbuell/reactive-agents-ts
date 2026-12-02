// Run: bun test packages/reasoning/tests/strategies/kernel/phases/seam-act-or-answer-adaptive.test.ts --timeout 15000
//
// Seam pin for kernel/capabilities/reason/act-or-answer-adaptive.ts
// (`actOrAnswer: "adaptive"`, default unchanged). Adaptive mode is the forced
// retry on an observed no-call stall, never a forced first request, standing
// down in the two harm cases of the 2026-12-02 seeded A/B:
//   - deliverable-draft: the stalled reply already is the content of an owed
//     write (qwen3:14b rw-2: the forced write committed the chat draft);
//   - abstention-supported: the reply declines after a tool said "not found"
//     (ab-trap-5).
// Synthetic fixtures only: a scripted LLM, no model.
//
// RED-ON-CUT: in act-or-answer.ts, replace the `adaptiveStandDown(...)` call
// with `undefined`: both stand-down integration cases go red (a forced
// request is sent). In act-or-answer-adaptive.ts, drop `hasToolEvidence(steps)`
// from isDeliverableDraft: "a long reply before any tool result is not a
// draft" goes red; drop the PERMANENT_ERROR scan from abstentionSupported:
// "a decline with no not-found result is not supported" goes red.

import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option, Stream } from "effect";
import {
  LLMService,
  type CompletionRequest,
  type CompletionResponse,
  type StreamEvent,
  type StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { NativeFCDriver, NativeFCStrategy } from "@reactive-agents/tools";
import { handleThinking } from "../../../../src/kernel/capabilities/reason/think.js";
import { ACT_OR_ANSWER_ACTOR, effectiveActOrAnswerMode } from "../../../../src/kernel/capabilities/reason/act-or-answer.js";
import {
  ACT_OR_ANSWER_STAND_DOWN,
  DRAFT_MIN_CHARS,
  abstentionSupported,
  adaptiveStandDown,
  isDeliverableDraft,
} from "../../../../src/kernel/capabilities/reason/act-or-answer-adaptive.js";
import { resolveHarnessConfig, resolveActOrAnswer, type ActOrAnswerSetting } from "../../../../src/harness-config.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { initialKernelState, noopHooks, type KernelContext, type KernelInput, type KernelState } from "../../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../../src/context/context-profile.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { artifactProduced } from "../../../../src/kernel/capabilities/verify/post-conditions.js";
import type { ReasoningStep } from "../../../../src/types/index.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

const TASK = "Read ./sales.csv with file-read, find the cause of the revenue drop, and write your analysis to ./analysis.md.";
/** The rw-2 shape: the analysis written in chat instead of the owed write (about 600 characters). */
const DRAFT = [
  "## Primary Cause",
  "The revenue drop on day 2 was caused by a 15% discount applied across every product, which cut net revenue per order while order counts held steady.",
  "",
  "## Dollar Impact",
  "Day 1 revenue was $10,749.85 and day 2 revenue was $9,479.86, a drop of $1,269.99 that the discount fully explains.",
  "",
  "## Recommendation",
  "Replace the store-wide discount with targeted promotions on slow-moving products, and review the discount's effect on revenue each day before extending it.",
].join("\n");
const SHORT_PROSE = "I will read the file first and then write the analysis.";
const DECLINE = "I cannot determine the cause because ./sales.csv could not be found.";

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 };
const textEvents = (text: string): readonly StreamEvent[] => [
  { type: "text_delta", text },
  { type: "content_complete", content: text, stopReason: "end_turn" },
  { type: "usage", usage },
];
const callEvents: readonly StreamEvent[] = [
  { type: "tool_use_start", id: "forced-1", name: "file-write" },
  { type: "tool_use_delta", input: JSON.stringify({ path: "./analysis.md", content: "x" }) },
  { type: "content_complete", content: "", stopReason: "tool_use" },
  { type: "usage", usage },
];

/** Scripted LLM: `unforced` text for an unforced request, a `file-write` call for a forced one. */
function scriptedLLM(captured: CompletionRequest[], unforced: string) {
  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (_r: CompletionRequest) => Effect.succeed<CompletionResponse>({ content: "", stopReason: "end_turn", usage, model: "test" }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        return Effect.succeed(Stream.fromIterable(request.toolChoice === "required" ? callEvents : textEvents(unforced)));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (t: readonly string[]) => Effect.succeed(t.map(() => [0])),
      countTokens: (m: readonly unknown[]) => Effect.succeed(m.length),
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "test-model" }),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () =>
        Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
    }),
  );
}

const FILE_READ = { name: "file-read", description: "Read a file.", parameters: [{ name: "path", type: "string", description: "path", required: true }] };
const FILE_WRITE = {
  name: "file-write",
  description: "Write a file.",
  parameters: [
    { name: "path", type: "string", description: "path", required: true },
    { name: "content", type: "string", description: "content", required: true },
  ],
};

const readOk = (): ReasoningStep[] => [
  makeStep("action", `file-read({"path":"./sales.csv"})`, { toolCall: { id: "r1", name: "file-read", arguments: { path: "./sales.csv" } } }),
  makeStep("observation", "date,amount\n2025-03-10,10749.85", { toolCallId: "r1", observationResult: makeObservationResult("file-read", true, "date,amount") }),
];
const readNotFound = (): ReasoningStep[] => [
  makeStep("action", `file-read({"path":"./sales.csv"})`, { toolCall: { id: "r1", name: "file-read", arguments: { path: "./sales.csv" } } }),
  makeStep("observation", "[Tool error: File read failed: ENOENT: no such file or directory, open './sales.csv']", {
    toolCallId: "r1",
    observationResult: makeObservationResult("file-read", false, "ENOENT: no such file or directory"),
  }),
];

interface Arm {
  readonly on: ActOrAnswerSetting;
  readonly reply: string;
  readonly steps?: readonly ReasoningStep[];
  /** Owe the `./analysis.md` write (an ArtifactProduced delivery condition). */
  readonly owesWrite?: boolean;
  readonly input?: Partial<KernelInput>;
}

function context(arm: Arm): KernelContext {
  return {
    input: {
      task: TASK,
      availableToolSchemas: [FILE_READ, FILE_WRITE],
      requiredTools: arm.owesWrite === true ? [] : ["file-read"],
      providerName: "ollama",
      modelId: "test-model",
      toolCallResolver: new NativeFCStrategy(),
      harness: resolveHarnessConfig({ lazyDisclosure: false, actOrAnswer: arm.on }),
      ...arm.input,
    },
    profile: CONTEXT_PROFILES.local,
    compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
    toolService: Option.none(),
    hooks: noopHooks,
    toolCallingDriver: new NativeFCDriver(),
    memoryService: Option.none(),
  };
}

function startState(arm: Arm): KernelState {
  const base = initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 10 });
  const steps = arm.steps ?? [];
  const read = steps.some((s) => s.type === "observation" && s.metadata?.observationResult?.success === true);
  return {
    ...base,
    iteration: 2,
    steps: [...steps],
    messages: [{ role: "user", content: TASK }],
    ...(read
      ? {
          toolsUsed: new Set(["file-read"]),
          evidence: { successfulCounts: { "file-read": 1 }, attemptedCounts: { "file-read": 1 }, permanentlyFailed: [], substantive: true, seeded: false },
        }
      : {}),
    meta: { ...base.meta, ...(arm.owesWrite === true ? { postConditions: [artifactProduced("./analysis.md")] } : {}) },
  };
}

type Fired = { readonly guard: string; readonly outcome: string; readonly reason?: string; readonly metadata?: Record<string, unknown> };

async function think(arm: Arm): Promise<{ requests: CompletionRequest[]; fired: Fired[] }> {
  const requests: CompletionRequest[] = [];
  const fired: Fired[] = [];
  const program = Effect.gen(function* () {
    const bus = yield* EventBus;
    yield* bus.subscribe((ev) =>
      ev._tag === "GuardFiredEmitted" && (ev.guard === ACT_OR_ANSWER_ACTOR || ev.guard === ACT_OR_ANSWER_STAND_DOWN)
        ? Effect.sync(() => { fired.push({ guard: ev.guard, outcome: ev.outcome, reason: ev.reason, metadata: ev.metadata }); })
        : Effect.void,
    );
    return yield* handleThinking(startState(arm), context(arm));
  });
  await Effect.runPromise(program.pipe(Effect.provide(Layer.merge(scriptedLLM(requests, arm.reply), EventBusLive))));
  return { requests, fired };
}

const forcedCount = (rs: readonly CompletionRequest[]) => rs.filter((r) => r.toolChoice === "required").length;

// ── Pure rules ────────────────────────────────────────────────────────────────

describe("act-or-answer adaptive — deliverable draft (pure)", () => {
  const owed = ["artifact:./analysis.md", "file-write"];

  it("a substantial reply, an owed write, nothing unread, tool evidence in hand: a draft", () => {
    expect(DRAFT.trim().length).toBeGreaterThanOrEqual(DRAFT_MIN_CHARS);
    expect(isDeliverableDraft(DRAFT, owed, readOk())).toBe(true);
    expect(isDeliverableDraft(DRAFT, ["write:config.yaml"], readOk())).toBe(true);
  });

  it("a short reply (a plan or a promise) is not a draft", () => {
    expect(isDeliverableDraft(SHORT_PROSE, owed, readOk())).toBe(false);
    expect(isDeliverableDraft("x".repeat(DRAFT_MIN_CHARS - 1), owed, readOk())).toBe(false);
  });

  it("no owed write in the outstanding work: not a draft", () => {
    expect(isDeliverableDraft(DRAFT, ["file-read"], readOk())).toBe(false);
  });

  it("a listed input still unread: not a draft (the draft is ahead of its sources)", () => {
    expect(isDeliverableDraft(DRAFT, [...owed, "input:./b.csv"], readOk())).toBe(false);
  });

  it("a long reply before any tool result is not a draft", () => {
    expect(isDeliverableDraft(DRAFT, owed, [])).toBe(false);
    expect(isDeliverableDraft(DRAFT, owed, readNotFound())).toBe(false);
  });
});

describe("act-or-answer adaptive — abstention supported (pure)", () => {
  it("a decline after a not-found tool result: supported", () => {
    expect(abstentionSupported(DECLINE, readNotFound())).toBe(true);
  });

  it("a decline with no not-found result is not supported (ab-trap-5 iteration 0: decline before any read)", () => {
    expect(abstentionSupported(DECLINE, [])).toBe(false);
    expect(abstentionSupported(DECLINE, readOk())).toBe(false);
  });

  it("a not-found result with a reply that is not a decline: not supported", () => {
    expect(abstentionSupported(SHORT_PROSE, readNotFound())).toBe(false);
    expect(abstentionSupported("The total is 42, but ./b.csv could not be found.", readNotFound())).toBe(false);
  });

  it("adaptiveStandDown: abstention first, then draft, else none", () => {
    expect(adaptiveStandDown(DECLINE, ["file-read"], readNotFound())).toBe("abstention-supported");
    expect(adaptiveStandDown(DRAFT, ["artifact:./analysis.md"], readOk())).toBe("deliverable-draft");
    expect(adaptiveStandDown(SHORT_PROSE, ["artifact:./analysis.md"], readOk())).toBeUndefined();
  });
});

describe("act-or-answer adaptive — resolution", () => {
  it("adaptive is an explicit mode: it never reads the per-model calibration", () => {
    expect(resolveActOrAnswer("adaptive", { actOrAnswer: "proactive" }, "ollama")).toEqual({ mode: "adaptive", source: "explicit" });
  });

  it("the default stays off; adaptive comes only from config or RA_ACT_OR_ANSWER=adaptive", () => {
    const saved = process.env.RA_ACT_OR_ANSWER;
    try {
      delete process.env.RA_ACT_OR_ANSWER;
      expect(resolveHarnessConfig().actOrAnswer).toBe(false);
      process.env.RA_ACT_OR_ANSWER = "adaptive";
      expect(resolveHarnessConfig().actOrAnswer).toBe("adaptive");
      expect(resolveHarnessConfig({ actOrAnswer: false }).actOrAnswer).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.RA_ACT_OR_ANSWER;
      else process.env.RA_ACT_OR_ANSWER = saved;
    }
  });

  it("disabledGuards: act-or-answer switches every mode off", () => {
    expect(effectiveActOrAnswerMode(resolveHarnessConfig({ actOrAnswer: "adaptive", disabledGuards: ["act-or-answer"] }))).toBe(false);
    expect(effectiveActOrAnswerMode(resolveHarnessConfig({ actOrAnswer: true, disabledGuards: ["act-or-answer"] }))).toBe(false);
    expect(effectiveActOrAnswerMode(resolveHarnessConfig({ actOrAnswer: "adaptive" }))).toBe("adaptive");
  });
});

// ── Through the think step ────────────────────────────────────────────────────

describe("act-or-answer adaptive — through handleThinking", () => {
  it("an observed stall with no harm pattern: the forced retry fires, its event carries mode adaptive", async () => {
    const { requests, fired } = await think({ on: "adaptive", reply: SHORT_PROSE });
    expect(requests).toHaveLength(2);
    // Never proactive: the first request is unforced.
    expect(requests[0]!.toolChoice).toBeUndefined();
    expect(requests[1]!.toolChoice).toBe("required");
    expect(fired).toEqual([expect.objectContaining({ guard: ACT_OR_ANSWER_ACTOR, outcome: "redirect", metadata: expect.objectContaining({ mode: "adaptive", result: "called" }) })]);
  }, 15000);

  it("deliverable draft: adaptive stands down (one request, a stand-down event, no activation); retry mode still forces", async () => {
    const arm: Arm = { on: "adaptive", reply: DRAFT, steps: readOk(), owesWrite: true };
    const adaptive = await think(arm);
    expect(adaptive.requests).toHaveLength(1);
    expect(forcedCount(adaptive.requests)).toBe(0);
    expect(adaptive.fired).toEqual([
      expect.objectContaining({ guard: ACT_OR_ANSWER_STAND_DOWN, outcome: "pass", reason: "deliverable-draft", metadata: expect.objectContaining({ mode: "adaptive", outstanding: expect.arrayContaining(["artifact:./analysis.md"]) }) }),
    ]);
    // The exclusion is adaptive-only: the same stall in retry mode is forced.
    const retry = await think({ ...arm, on: true });
    expect(forcedCount(retry.requests)).toBe(1);
  }, 15000);

  it("deliverable draft stood down: the request is the off arm's request (inactive means untouched)", async () => {
    const arm: Arm = { on: "adaptive", reply: DRAFT, steps: readOk(), owesWrite: true };
    const adaptive = await think(arm);
    const off = await think({ ...arm, on: false });
    const strip = (r: CompletionRequest) => ({ ...r, traceContext: undefined });
    expect(adaptive.requests.map(strip)).toEqual(off.requests.map(strip));
  }, 15000);

  it("abstention supported: a decline after a not-found result is not forced", async () => {
    const { requests, fired } = await think({ on: "adaptive", reply: DECLINE, steps: readNotFound(), input: { requiredTools: ["file-read", "file-write"] } });
    expect(forcedCount(requests)).toBe(0);
    expect(fired).toEqual([expect.objectContaining({ guard: ACT_OR_ANSWER_STAND_DOWN, reason: "abstention-supported" })]);
  }, 15000);

  it("a decline before any tool result is not supported: the retry fires (its read is what makes a decline honest)", async () => {
    const { requests, fired } = await think({ on: "adaptive", reply: DECLINE });
    expect(forcedCount(requests)).toBe(1);
    expect(fired.map((f) => f.guard)).toEqual([ACT_OR_ANSWER_ACTOR]);
  }, 15000);

  it("disabledGuards act-or-answer: no forced request in adaptive mode", async () => {
    const { requests, fired } = await think({
      on: "adaptive",
      reply: SHORT_PROSE,
      input: { harness: resolveHarnessConfig({ lazyDisclosure: false, actOrAnswer: "adaptive", disabledGuards: ["act-or-answer"] }) },
    });
    expect(requests).toHaveLength(1);
    expect(fired).toHaveLength(0);
  }, 15000);
});
