// Run: bun test packages/reasoning/tests/kernel/seam-final-turn-thinking.test.ts --timeout 20000
//
// Seam pin for kernel/capabilities/reason/final-turn-thinking.ts (harness
// switch `finalTurnThinking`, `"adaptive"` | `"off"`, default off). Efficiency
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
// non-thinking-model case goes red.

import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, TestLLMService, type CompletionRequest, type TestTurn } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import {
  FINAL_TURN_THINKING_GUARD,
  finalTurnThinkingOn,
  shouldTurnFinalThinkingOff,
  type FinalTurnThinkingFacts,
} from "../../src/kernel/capabilities/reason/final-turn-thinking.js";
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
});

describe("final-turn thinking: resolution (default off)", () => {
  const saved = process.env.RA_FINAL_TURN_THINKING;
  afterEach(() => {
    if (saved === undefined) delete process.env.RA_FINAL_TURN_THINKING;
    else process.env.RA_FINAL_TURN_THINKING = saved;
  });

  it("absent by default; adaptive from config or RA_FINAL_TURN_THINKING=adaptive; config off beats env", () => {
    delete process.env.RA_FINAL_TURN_THINKING;
    expect("finalTurnThinking" in resolveHarnessConfig()).toBe(false);
    expect(resolveHarnessConfig({ finalTurnThinking: "adaptive" }).finalTurnThinking).toBe("adaptive");
    process.env.RA_FINAL_TURN_THINKING = "adaptive";
    expect(resolveHarnessConfig().finalTurnThinking).toBe("adaptive");
    expect("finalTurnThinking" in resolveHarnessConfig({ finalTurnThinking: "off" })).toBe(false);
  });

  it("disabledGuards final_turn_thinking switches adaptive off", () => {
    expect(finalTurnThinkingOn(resolveHarnessConfig({ finalTurnThinking: "adaptive" }))).toBe(true);
    expect(finalTurnThinkingOn(resolveHarnessConfig({ finalTurnThinking: "adaptive", disabledGuards: ["final_turn_thinking"] }))).toBe(false);
  });
});

/** Records every streamed request; plays `turns` in order. */
function scriptedModel(turns: readonly TestTurn[]) {
  const requests: CompletionRequest[] = [];
  const script = TestLLMService([...turns]);
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      ...script,
      stream: (req) => {
        requests.push(req);
        return script.stream(req);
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
  opts: { readonly thinkingModel?: boolean; readonly providerName?: string } = {},
) {
  const model = scriptedModel(turns);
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

  it("off (default): the answer call is unchanged", async () => {
    const off = await run({}, GATHER_THEN_ANSWER);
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
