// Run: bun test packages/reasoning/tests/kernel/seam-final-turn-thinking.test.ts --timeout 20000
//
// Seam pin for kernel/capabilities/reason/final-turn-thinking.ts (harness
// switch `finalTurnThinking`, `"adaptive"` | `"off"`, default adaptive). Efficiency
// census 2026-12-02 lever L8: on thinking tiers the answer-only final
// iteration is the biggest single cost. Adaptive mode requests thinking OFF on
// that one call and KEEPS its tools and output budget (the part of the
// rejected `leanFinalTurn` that caused harm was withholding the tools).
// Zero tokens: a scripted model and tool service.
//
// RED-ON-CUT: drop `|| finalThinking.off` from the `thinking: false` spread in
// think.ts: the "adaptive" case goes red (no thinking override). Drop the
// `takenAtActions !== actions` check in shouldTurnFinalThinkingOff: the "only
// once per tool call" case goes red. Drop `t.thinkingModel &&`: the
// non-thinking-model case goes red. Drop `&& !t.offIneffective`: the "never
// again once ... reasoning anyway" case goes red. Drop the
// noteThinkingSuppressed call in consume-think-stream.ts: the
// "thinkingSuppressed false" end-to-end case goes red (2 thinking-off calls).

import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, type CompletionRequest, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import {
  FINAL_TURN_THINKING_GUARD,
  finalTurnThinkingOn,
  noteThinkingSuppressed,
  shouldTurnFinalThinkingOff,
  type FinalTurnThinkingFacts,
} from "../../src/kernel/capabilities/reason/final-turn-thinking.js";
import { initialKernelState } from "../../src/kernel/state/kernel-state.js";
import { resolveHarnessConfig, type HarnessConfig } from "../../src/harness-config.js";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";

const TASK = "Use the gather tool to get the regional sales figures, then tell me which region grew fastest.";
const EVIDENCE = "north=+14%; south=+9%; west=+6%";
const ANSWER = "The north region grew fastest, at 14%, ahead of the south (9%) and the west (6%).";
const PARAMS = [{ name: "q", type: "string", required: true }];
const GATHER = { name: "gather", description: "Gather sales data.", parameters: PARAMS };

const BASE: FinalTurnThinkingFacts = {
  enabled: true,
  thinkingModel: true,
  providerName: "ollama",
  nativeFC: true,
  planPosture: false,
  toolsWithheld: false,
  declaresToolWork: true,
  toolWorkSettled: true,
  inputsRead: true,
  actions: 1,
  takenAtActions: undefined,
  offIneffective: false,
};

describe("final-turn thinking: when a call runs with thinking off (pure)", () => {
  it("answer-only iteration on a thinking Ollama model, not yet taken: thinking off", () => {
    expect(shouldTurnFinalThinkingOff(BASE)).toBe(true);
  });

  it("only a thinking-capable model, only on Ollama (paid tiers keep their reasoning)", () => {
    expect(shouldTurnFinalThinkingOff({ ...BASE, thinkingModel: false })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, providerName: "anthropic" })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, providerName: undefined })).toBe(false);
  });

  it("switch off, text-parse, plan posture, tools withheld by another mechanism: never", () => {
    expect(shouldTurnFinalThinkingOff({ ...BASE, enabled: false })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, nativeFC: false })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, planPosture: true })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, toolsWithheld: true })).toBe(false);
  });

  it("not answer-only (lean final turn rule): no tool work declared, work open, an input unread", () => {
    expect(shouldTurnFinalThinkingOff({ ...BASE, declaresToolWork: false })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, toolWorkSettled: false })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, inputsRead: false })).toBe(false);
  });

  it("only once per tool call", () => {
    expect(shouldTurnFinalThinkingOff({ ...BASE, takenAtActions: 1 })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, actions: 2, takenAtActions: 1 })).toBe(true);
  });

  it("never again once a thinking-off request in this run came back with the model reasoning anyway", () => {
    expect(shouldTurnFinalThinkingOff({ ...BASE, offIneffective: true })).toBe(false);
    expect(shouldTurnFinalThinkingOff({ ...BASE, actions: 2, takenAtActions: 1, offIneffective: true })).toBe(false);
  });
});

describe("final-turn thinking: the observed thinking-off outcome (pure)", () => {
  const state = initialKernelState({ maxIterations: 3, strategy: "react-kernel", kernelType: "react", taskId: "ftt-note" });

  it("only thinkingSuppressed === false marks the run; true and absent leave it as it was", () => {
    expect(noteThinkingSuppressed(state, false).meta.thinkingOffIneffective).toBe(true);
    expect(noteThinkingSuppressed(state, true)).toBe(state);
    expect(noteThinkingSuppressed(state, undefined)).toBe(state);
  });

  it("sticky for the run: a later suppressed call does not clear it", () => {
    const marked = noteThinkingSuppressed(state, false);
    expect(noteThinkingSuppressed(marked, true).meta.thinkingOffIneffective).toBe(true);
  });
});

describe("final-turn thinking: resolution (default adaptive since the 2026-12-02 adaptive gate)", () => {
  const saved = process.env.RA_FINAL_TURN_THINKING;
  afterEach(() => {
    if (saved === undefined) delete process.env.RA_FINAL_TURN_THINKING;
    else process.env.RA_FINAL_TURN_THINKING = saved;
  });

  it("adaptive by default (no config, no env); config off turns it off", () => {
    delete process.env.RA_FINAL_TURN_THINKING;
    expect(resolveHarnessConfig().finalTurnThinking).toBe("adaptive");
    expect(finalTurnThinkingOn(resolveHarnessConfig())).toBe(true);
    expect("finalTurnThinking" in resolveHarnessConfig({ finalTurnThinking: "off" })).toBe(false);
  });

  it("RA_FINAL_TURN_THINKING=off (or 0) turns it off; any other value keeps it on; config beats env both ways", () => {
    for (const off of ["off", "0"]) {
      process.env.RA_FINAL_TURN_THINKING = off;
      expect("finalTurnThinking" in resolveHarnessConfig()).toBe(false);
      expect(resolveHarnessConfig({ finalTurnThinking: "adaptive" }).finalTurnThinking).toBe("adaptive");
    }
    for (const on of ["adaptive", "1"]) {
      process.env.RA_FINAL_TURN_THINKING = on;
      expect(resolveHarnessConfig().finalTurnThinking).toBe("adaptive");
      expect("finalTurnThinking" in resolveHarnessConfig({ finalTurnThinking: "off" })).toBe(false);
    }
  });

  it("disabledGuards final_turn_thinking switches adaptive off", () => {
    expect(finalTurnThinkingOn(resolveHarnessConfig({ finalTurnThinking: "adaptive" }))).toBe(true);
    expect(finalTurnThinkingOn(resolveHarnessConfig({ finalTurnThinking: "adaptive", disabledGuards: ["final_turn_thinking"] }))).toBe(false);
  });
});

/**
 * Records every streamed request; plays `turns` in order. `suppressed`, when
 * set, is what a provider reports on the usage event of a thinking-off request
 * (`resolvedParams.thinkingSuppressed`); unset = the provider reports nothing.
 */
function scriptedModel(turns: readonly TestTurn[], suppressed?: boolean) {
  const requests: CompletionRequest[] = [];
  const script = TestLLMService([...turns]);
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      ...script,
      stream: (req) => {
        requests.push(req);
        if (req.thinking !== false || suppressed === undefined) return script.stream(req);
        return script.stream(req).pipe(
          Effect.map((s) =>
            s.pipe(
              Stream.map((ev: StreamEvent): StreamEvent =>
                ev.type === "usage" ? { ...ev, resolvedParams: { ...ev.resolvedParams, thinkingSuppressed: suppressed } } : ev,
              ),
            ),
          ),
        );
      },
    }),
  );
  return { layer, requests };
}

const BUDGET = {
  ...defaultReasoningConfig,
  strategies: {
    ...defaultReasoningConfig.strategies,
    reactive: { ...defaultReasoningConfig.strategies.reactive, maxIterations: 6, maxIterationsExplicit: true },
  },
};

async function run(
  harness: HarnessConfig,
  turns: readonly TestTurn[],
  opts: { readonly thinkingModel?: boolean; readonly providerName?: string; readonly suppressed?: boolean } = {},
) {
  const model = scriptedModel(turns, opts.suppressed);
  const tools = mockToolServiceLayer({
    execute: () => Effect.succeed({ success: true, result: { finding: EVIDENCE } }),
    getTool: (name: string) => Effect.succeed({ name, description: "test", parameters: PARAMS }),
  });
  const profile = { tier: "local" as const, thinkingModel: opts.thinkingModel ?? true };
  const fired: { outcome: string; metadata?: Record<string, unknown> }[] = [];
  const program = Effect.gen(function* () {
    const bus = yield* EventBus;
    yield* bus.subscribe((ev) =>
      ev._tag === "GuardFiredEmitted" && ev.guard === FINAL_TURN_THINKING_GUARD
        ? Effect.sync(() => { fired.push({ outcome: ev.outcome, metadata: ev.metadata }); })
        : Effect.void,
    );
    return yield* executeReactive({
      taskDescription: TASK,
      taskType: "research",
      memoryContext: "",
      availableTools: ["gather"],
      availableToolSchemas: [GATHER],
      requiredTools: ["gather"],
      config: BUDGET,
      contextProfile: profile,
    } as never);
  });
  const result = await Effect.runPromise(
    provideTestEnvelope(
      program.pipe(Effect.provide(Layer.mergeAll(model.layer, tools, EventBusLive))),
      // The kernel reads the provider and profile off the run envelope (the model facet).
      buildRunEnvelope({ harness, contextProfile: profile, providerName: opts.providerName ?? "ollama" }),
    ),
  );
  return { result, requests: model.requests, fired };
}

const GATHER_THEN_ANSWER: readonly TestTurn[] = [
  { toolCall: { id: "g1", name: "gather", args: { q: "sales" } } },
  { text: ANSWER },
];

describe("end to end: the answer-only call runs with thinking off, tools kept", () => {
  it("adaptive: the answer call has thinking off, the same tools and the same budget; one activation record", async () => {
    const { result, requests, fired } = await run({ finalTurnThinking: "adaptive" }, GATHER_THEN_ANSWER);
    expect(requests.length).toBe(2);
    const [first, answer] = requests;
    // Only that call: the tool-selection call keeps its thinking.
    expect("thinking" in first!).toBe(false);
    expect(answer!.thinking).toBe(false);
    // Tools kept: the answer call offers the same tools as the first.
    expect((answer!.tools ?? []).map((t) => t.name)).toEqual((first!.tools ?? []).map((t) => t.name));
    expect(answer!.tools?.length ?? 0).toBeGreaterThan(0);
    expect(answer!.maxTokens).toBe(first!.maxTokens);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ outcome: "redirect", metadata: { thinking: false, actions: 1 } });
    expect(Number(fired[0]!.metadata?.["toolsKept"])).toBeGreaterThan(0);
    expect(String(result.output ?? "")).toContain(ANSWER);
  }, 20000);

  it("default (no config): the answer call has thinking off, as adaptive", async () => {
    const saved = process.env.RA_FINAL_TURN_THINKING;
    delete process.env.RA_FINAL_TURN_THINKING;
    try {
      const dflt = await run({}, GATHER_THEN_ANSWER);
      expect(dflt.requests.length).toBe(2);
      expect(dflt.requests[1]!.thinking).toBe(false);
      expect(dflt.fired).toHaveLength(1);
    } finally {
      if (saved !== undefined) process.env.RA_FINAL_TURN_THINKING = saved;
    }
  }, 20000);

  it("off: the answer call is unchanged", async () => {
    const off = await run({ finalTurnThinking: "off" }, GATHER_THEN_ANSWER);
    expect(off.requests.length).toBe(2);
    expect("thinking" in off.requests[1]!).toBe(false);
    expect(off.fired).toHaveLength(0);
  }, 20000);

  it("adaptive, but the model has no thinking mode, or the provider is not Ollama: untouched", async () => {
    for (const opts of [{ thinkingModel: false }, { providerName: "anthropic" }]) {
      const { requests, fired } = await run({ finalTurnThinking: "adaptive" }, GATHER_THEN_ANSWER, opts);
      expect(requests.every((r) => !("thinking" in r))).toBe(true);
      expect(fired).toHaveLength(0);
    }
  }, 20000);

  it("adaptive: a reply that is not the answer gets thinking back; no second activation without a new tool call", async () => {
    const { requests, fired } = await run({ finalTurnThinking: "adaptive" }, [
      { toolCall: { id: "g1", name: "gather", args: { q: "sales" } } },
      { text: "Next I will check the east region." },
      { text: ANSWER },
    ]);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    expect(requests[1]!.thinking).toBe(false);
    expect("thinking" in requests[2]!).toBe(false);
    expect(fired).toHaveLength(1);
  }, 20000);
});

describe("end to end: gated on the observed thinking-off outcome (resolvedParams.thinkingSuppressed)", () => {
  // Two answer-only opportunities: after the first tool call (the reply is not
  // the answer) and after a second tool call.
  const TWO_CHANCES: readonly TestTurn[] = [
    { toolCall: { id: "g1", name: "gather", args: { q: "sales" } } },
    { text: "Next I will check the east region." },
    { toolCall: { id: "g2", name: "gather", args: { q: "east region sales" } } },
    { text: ANSWER },
  ];
  const offRequests = (rs: readonly CompletionRequest[]) => rs.filter((r) => r.thinking === false).length;

  it("thinkingSuppressed false: the model reasoned anyway, so no second activation; one pass@not-suppressed record", async () => {
    const { requests, fired } = await run({ finalTurnThinking: "adaptive" }, TWO_CHANCES, { suppressed: false });
    expect(requests.length).toBe(4);
    expect(requests[1]!.thinking).toBe(false);
    expect(offRequests(requests)).toBe(1);
    expect(fired.map((f) => f.outcome)).toEqual(["redirect", "pass"]);
    expect(fired[1]!.metadata).toMatchObject({ cause: "not-suppressed", actions: 2 });
  }, 20000);

  it("thinkingSuppressed true, or not reported: today's behavior, a second activation after the new tool call", async () => {
    for (const suppressed of [true, undefined]) {
      const { requests, fired } = await run({ finalTurnThinking: "adaptive" }, TWO_CHANCES, { suppressed });
      expect(requests.length).toBe(4);
      expect(requests[1]!.thinking).toBe(false);
      expect(requests[3]!.thinking).toBe(false);
      expect(offRequests(requests)).toBe(2);
      expect(fired.map((f) => f.outcome)).toEqual(["redirect", "redirect"]);
    }
  }, 20000);
});
