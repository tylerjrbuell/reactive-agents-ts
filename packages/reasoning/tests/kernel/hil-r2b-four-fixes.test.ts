// Run: bun run repo test packages/reasoning/tests/kernel/hil-r2b-four-fixes.test.ts
//
// Tier A red-on-cut pins for HIL R2b four surgical fixes (item 366 / ledger #96):
//   1. guard:kv_prefix_stability emits metadata.cause === "append-once-tool-result-budget"
//   2. observationMasking defaults ON (batched, stride 6, keep 4, minChars 400) with
//      capability-aware minPromptTokensToMask gate (0 local / 12000 cloud when
//      supportsPromptCaching === true)
//   3. normalize-think-response disables provedNative bypass when toolsWithheld === true
//      so <tool_call> text on a withheld answer turn is parsed and refused/re-asked
//      (reproducing 01MAX84BHSB2005H77N21CRWHK.jsonl)
//   4. broken-tool-exit returns null whenever state.status !== "thinking" so queued
//      native tool calls in state.status === "acting" are never dropped
//      (reproducing 01MAX9NMHZ6D5C7H2E7VKT37M9.jsonl)
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import {
  LLMService,
  type CompletionRequest,
  type CompletionResponse,
  type StreamEvent,
  type StructuredCompletionRequest,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { NativeFCDriver, NativeFCStrategy } from "@reactive-agents/tools";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { proposeBrokenToolExit } from "../../src/kernel/loop/broken-tool-exit.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { makeKernelInput, makeKernelRunOptions, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { project, type AssemblyInput } from "../../src/assembly/project.js";
import { EventLog, type AgentEvent as AssemblyEvent } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { normalizeThinkResponse } from "../../src/kernel/capabilities/reason/normalize-think-response.js";
import type { ResolvedToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import {
  WITHHELD_CALL_REFUSAL,
  answerTurnReaskDue,
  withheldTurnCalledTool,
} from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import type { KernelContext, KernelInput, KernelRunOptions } from "../../src/kernel/state/kernel-state.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const TOOLS: readonly ToolSchema[] = [
  {
    name: "file-read",
    description: "Read a file from disk.",
    parameters: [{ name: "path", type: "string", description: "File path", required: true }],
  },
  {
    name: "web-search",
    description: "Search the web.",
    parameters: [{ name: "query", type: "string", description: "Query", required: true }],
  },
];

type Turn =
  | { readonly calls: readonly { readonly name: string; readonly args: Record<string, unknown> }[] }
  | { readonly text: string };

const usage = { inputTokens: 600, outputTokens: 150, totalTokens: 750, estimatedCost: 0 };

const eventsFor = (turn: Turn, n: number): readonly StreamEvent[] => {
  if ("text" in turn) {
    return [
      { type: "text_delta", text: turn.text },
      { type: "content_complete", content: turn.text, stopReason: "end_turn" },
      { type: "usage", usage },
    ];
  }
  return [
    ...turn.calls.flatMap((c, j): StreamEvent[] => [
      { type: "tool_use_start", id: `call-${n}-${j}`, name: c.name },
      { type: "tool_use_delta", input: JSON.stringify(c.args) },
    ]),
    { type: "content_complete", content: "", stopReason: "tool_use" },
    { type: "usage", usage },
  ];
};

function scriptedLLM(
  turns: readonly Turn[],
  captured: CompletionRequest[],
  opts: { readonly provider?: string; readonly model?: string; readonly supportsPromptCaching?: boolean } = {},
) {
  const provider = opts.provider ?? "ollama";
  const model = opts.model ?? "cogito:8b";
  return Layer.succeed(
    LLMService,
    LLMService.of({
      complete: (_r: CompletionRequest) =>
        Effect.succeed<CompletionResponse>({ content: "Done.", stopReason: "end_turn", usage, model }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        const n = captured.length - 1;
        const turn = turns[n] ?? { text: "Done." };
        return Effect.succeed(Stream.fromIterable(eventsFor(turn, n)));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (t: readonly string[]) => Effect.succeed(t.map(() => [0])),
      countTokens: (m: readonly unknown[]) => Effect.succeed(m.length),
      getModelConfig: () => Effect.succeed({ provider, model }),
      getStructuredOutputCapabilities: () =>
        Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () =>
        Effect.succeed({
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsSystemPrompt: true,
          supportsLogprobs: false,
          supportsNativeStreaming: true,
          supportsPromptCaching: opts.supportsPromptCaching ?? false,
        }),
    }),
  );
}

const toolLayer = mockToolServiceLayer({
  execute: (req) =>
    Effect.sync(() => {
      const args = (req.arguments ?? {}) as Record<string, unknown>;
      const label = String(args.path ?? args.query ?? "item");
      return { success: true, result: `${req.toolName}:${label} ${"a".repeat(1000)}` };
    }),
  getTool: (name) =>
    Effect.succeed({
      name,
      description: `${name} tool`,
      parameters: TOOLS.find((t) => t.name === name)?.parameters ?? [],
    }),
});

describe("Fix 1: guard:kv_prefix_stability emits metadata.cause", () => {
  it("emits metadata.cause === 'append-once-tool-result-budget' on projected tool-result turns", async () => {
    const turns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "src/alpha.ts" } }] },
      { text: "Alpha exports a thousand a's." },
    ];
    const captured: CompletionRequest[] = [];
    const events: AgentEvent[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Effect.sync(() => void events.push(ev)));
        return yield* runPass(
          reactKernel,
          {
            task: "Read src/alpha.ts and summarize it.",
            availableToolSchemas: TOOLS,
            allToolSchemas: TOOLS,
            providerName: "ollama",
            modelId: "cogito:8b",
            contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
          },
          { maxIterations: 5, strategy: "reactive", kernelType: "react", taskId: "fix1-kv-cause", modelId: "cogito:8b" },
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(turns, captured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    const kvEvents = events.filter(
      (e): e is Extract<AgentEvent, { _tag: "GuardFiredEmitted" }> =>
        e._tag === "GuardFiredEmitted" && e.guard === "kv_prefix_stability" && e.outcome === "pass",
    );
    expect(kvEvents.length).toBeGreaterThanOrEqual(1);
    for (const ev of kvEvents) {
      expect(ev.metadata?.cause).toBe("append-once-tool-result-budget");
    }
  }, 20000);
});

describe("Fix 2: observationMasking default ON + stride-2 keep-2 + capability-aware 2K cloud threshold", () => {
  function buildProjectionInput(
    count: number,
    sizePerResult: number,
    supportsPromptCaching: boolean,
    harness = resolveHarnessConfig(),
  ): AssemblyInput {
    const store = new ResultStore();
    const events: AssemblyEvent[] = [{ kind: "goal", text: "analyze all results" }];
    for (let i = 0; i < count; i++) {
      const ref = `_tool_result_${i}`;
      store.putWithRef(ref, "web-search", `res-${i} ${"x".repeat(sizePerResult)}`);
      events.push({ kind: "tool_called", tool: "web-search", callId: `c${i}`, args: { query: `q${i}` } });
      events.push({ kind: "tool_result", callId: `c${i}`, ref, shape: "string" });
    }
    const capability = resolveCapability({
      window: 200_000,
      outputBudget: 4_000,
      dialect: "native-fc",
      tier: "mid",
      supportsPromptCaching,
      harness,
    });
    return {
      log: new EventLog(events),
      capability,
      store,
      persona: { system: "You are a helpful assistant." },
      tools: { schemas: [] },
      harness,
    };
  }

  const toolTexts = (i: AssemblyInput): string[] =>
    project(i).request.messages.flatMap((m) =>
      m.role === "tool_result" && typeof m.content === "string" ? [m.content] : [],
    );

  it("defaults observationMasking ON with batched cadence, stride 2, keep 2, minChars 1500; enabled:false disables it", () => {
    const def = resolveHarnessConfig();
    expect(def.observationMasking).toEqual({
      enabled: true,
      cadence: "batched",
      batchStride: 2,
      keepRecentToolResults: 2,
      minCharsToMask: 1500,
    });
    expect("minPromptTokensToMask" in def.observationMasking!).toBe(false);
    expect(resolveHarnessConfig({ observationMasking: { enabled: false } }).observationMasking).toBeUndefined();
  });

  it("local (supportsPromptCaching: false): 0 masks for n<=3, masks 0..1 at n=4..5 keeping last 2 verbatim, grows to 0..3 at n=6", () => {
    // n=3 -> past=1 -> floor(1/2)*2 = 0
    const at3 = toolTexts(buildProjectionInput(3, 2000, false));
    expect(at3.filter((t) => t.startsWith("[observation masked:"))).toHaveLength(0);

    // n=4 -> past=2 -> boundary=2 (0..1 masked, 2..3 verbatim)
    const at4 = toolTexts(buildProjectionInput(4, 2000, false));
    expect(at4.slice(0, 2).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(at4.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);

    // Between boundaries (n=5): prefix 0..1 stays byte-identical and 2..4 stay verbatim
    const at5 = toolTexts(buildProjectionInput(5, 2000, false));
    expect(at5.slice(0, 2)).toEqual(at4.slice(0, 2));
    expect(at5.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);

    // n=6 -> past=4 -> boundary=4 (0..3 masked, 4..5 verbatim)
    const at6 = toolTexts(buildProjectionInput(6, 2000, false));
    expect(at6.slice(0, 2)).toEqual(at4.slice(0, 2));
    expect(at6.slice(0, 4).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(at6.slice(4).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
  });

  it("cloud (supportsPromptCaching: true): 0 masks below 2K prompt tokens; masks strictly on stride 2 above 2K", () => {
    // 4 * 1600 chars ≈ 1.7K tokens (< 2K) -> 0 masked
    const below2k = toolTexts(buildProjectionInput(4, 1600, true));
    expect(below2k.filter((t) => t.startsWith("[observation masked:"))).toHaveLength(0);

    // 4 * 2500 chars ≈ 2.6K+ tokens (>= 2K) -> masks 0..1, keeps 2..3 verbatim
    const at4Above = toolTexts(buildProjectionInput(4, 2500, true));
    expect(at4Above.slice(0, 2).every((t) => t.startsWith("[observation masked:"))).toBe(true);
    expect(at4Above.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);

    // n=5 above 2K -> prefix 0..1 stays byte-identical (stride 2)
    const at5Above = toolTexts(buildProjectionInput(5, 2500, true));
    expect(at5Above.slice(0, 2)).toEqual(at4Above.slice(0, 2));
    expect(at5Above.slice(2).every((t) => !t.startsWith("[observation masked:"))).toBe(true);
  });

  it("threads supportsPromptCaching from resolveModelCapability(provider, model) in think.ts (ollama masks at n=4 <2K; anthropic skips <2K)", async () => {
    const fourCallsAndAnswer: readonly Turn[] = [
      ...Array.from({ length: 4 }, (_, i) => ({ calls: [{ name: "file-read", args: { path: `f${i}.ts` } }] })),
      { text: "Finished reading all 4 files." },
    ];
    const largeToolLayer = mockToolServiceLayer({
      execute: (req) =>
        Effect.sync(() => {
          const args = (req.arguments ?? {}) as Record<string, unknown>;
          const label = String(args.path ?? args.query ?? "item");
          const pad = label.endsWith("f0.ts") || label.endsWith("f1.ts") ? 1600 : 200;
          return { success: true, result: `${req.toolName}:${label} ${"a".repeat(pad)}` };
        }),
      getTool: (name) =>
        Effect.succeed({
          name,
          description: `${name} tool`,
          parameters: TOOLS.find((t) => t.name === name)?.parameters ?? [],
        }),
    });

    const localCaptured: CompletionRequest[] = [];
    await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Read files f0.ts through f3.ts and summarize.",
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          providerName: "ollama",
          modelId: "cogito:8b",
          contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
        },
        { maxIterations: 10, strategy: "reactive", kernelType: "react", taskId: "fix2-local-thread", modelId: "cogito:8b" },
      ).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(fourCallsAndAnswer, localCaptured, { provider: "ollama", model: "cogito:8b", supportsPromptCaching: false }), largeToolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    const cloudCaptured: CompletionRequest[] = [];
    await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Read files f0.ts through f3.ts and summarize.",
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          providerName: "anthropic",
          modelId: "claude-sonnet-4-6",
          contextProfile: { tier: "frontier", maxTokens: 200_000, explicitNumCtx: 200_000 },
        },
        { maxIterations: 10, strategy: "reactive", kernelType: "react", taskId: "fix2-cloud-thread", modelId: "claude-sonnet-4-6" },
      ).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(fourCallsAndAnswer, cloudCaptured, { provider: "anthropic", model: "claude-sonnet-4-6", supportsPromptCaching: true }), largeToolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    const countMasked = (req: CompletionRequest): number =>
      req.messages.filter((m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("[observation masked:")).length;

    // On turn 4 (4 tool results in thread, ~1.8K tokens < 2K): local masks 2, cloud masks 0.
    expect(localCaptured.length).toBe(5);
    expect(cloudCaptured.length).toBe(5);
    expect(countMasked(localCaptured[4]!)).toBe(2);
    expect(countMasked(cloudCaptured[4]!)).toBe(0);
  }, 25000);
});

describe("Fix 3: toolsWithheld disables provedNative bypass so <tool_call> text is refused/re-asked", () => {
  it("normalizeThinkResponse parses <tool_call> text when toolsWithheld === true even after prior native calls", async () => {
    const priorNativeThought = makeStep("thought", "", {
      assistantTurn: {
        disposition: "calls",
        consumedSpans: [],
        callIds: ["call-0-0"],
        deliverableText: "",
        source: "native",
        dialect: "native-fc",
      },
    });
    const state = makeKernelState({
      status: "thinking",
      iteration: 2,
      steps: [priorNativeThought],
    });
    const input = makeKernelInput({
      task: "Inspect src/alpha.ts and summarize it.",
      availableToolSchemas: TOOLS,
      allToolSchemas: TOOLS,
      toolCallResolver: new NativeFCStrategy(),
    });
    const context: KernelContext = {
      input,
      profile: CONTEXT_PROFILES.mid,
      toolCallingDriver: new NativeFCDriver(),
      hooks: {
        onThought: () => Effect.void,
        onAction: () => Effect.void,
        onObservation: () => Effect.void,
        onDone: () => Effect.void,
        onError: () => Effect.void,
      },
    };
    const toolSurface: ResolvedToolSurface = {
      universe: TOOLS,
      visible: TOOLS,
      callable: TOOLS,
      reasons: new Map(),
    };
    const toolCallText = '<tool_call>{"name": "file-read", "arguments": {"path": "src/alpha.ts"}}</tool_call>';

    const res = await Effect.runPromise(
      normalizeThinkResponse({
        state,
        context,
        toolSurface,
        gatedToolSchemas: TOOLS,
        llmTools: [],
        systemPromptWithDriver: "sys",
        conversationMessages: [{ role: "user", content: "task" }],
        missingRequiredForPressure: [],
        surfaceDeniedTool: false,
        surfaceGateNarrowed: false,
        deniedToolNames: [],
        accumulatedContent: toolCallText,
        accumulatedThinking: "",
        accumulatedUsage: usage,
        accumulatedLogprobs: [],
        accumulatedToolCalls: [],
        accumulatedStopReason: "end_turn",
        toolsWithheld: true,
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(res._tag).toBe("continue");
    if (res._tag === "continue") {
      expect(res.assistantTurn.meta.callIds.length).toBeGreaterThan(0);
      expect(res.assistantTurn.meta.source).toBe("text");
      expect(withheldTurnCalledTool(true, res.assistantTurn.meta, [])).toBe(true);
    }
  }, 15000);

  it("reproduces 01MAX84BHSB2005H77N21CRWHK: previously-native model printing <tool_call> on a withheld answer turn is refused and re-asked, never shipped as success", async () => {
    const toolCallText = '<tool_call>{"name": "file-read", "arguments": {"path": "src/beta.ts"}}</tool_call>';
    const proseAnswer = "Both src/alpha.ts and src/beta.ts contain 1000 a characters.";
    // Turn 0: native file-read (proves native calling).
    // Turn 1: native file-read -> acts -> budget answer turn reserves toolsWithheld=true.
    // Turn 2 (toolsWithheld=true): model prints <tool_call> JSON text -> REFUSED & re-asked!
    // Turn 3 (re-asked toolsWithheld=true): model replies in plain prose -> succeeds cleanly.
    const turns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "src/alpha.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/beta.ts" } }] },
      { text: toolCallText },
      { text: proseAnswer },
    ];
    const captured: CompletionRequest[] = [];

    const result = await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Read src/alpha.ts and src/beta.ts and summarize both.",
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          toolCallResolver: new NativeFCStrategy(),
          providerName: "ollama",
          modelId: "cogito:8b",
          contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
          harness: resolveHarnessConfig({ budgetAnswerTurn: true }),
        },
        { maxIterations: 3, strategy: "reactive", kernelType: "react", taskId: "fix3-withheld-toolcall", modelId: "cogito:8b" },
      ).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(turns, captured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );

    // Turn 2 was the withheld answer turn; Turn 3 was the re-asked withheld answer turn.
    expect(captured.length).toBe(4);
    expect(captured[2]!.tools ?? []).toHaveLength(0);
    expect(captured[3]!.tools ?? []).toHaveLength(0);
    // The <tool_call> text was refused (never shipped) and the re-ask delivered prose.
    expect(result.steps.some((s) => s.type === "observation" && s.content === WITHHELD_CALL_REFUSAL)).toBe(true);
    expect(result.output ?? "").not.toContain("<tool_call>");
    expect(result.output ?? "").toContain(proseAnswer);

    // Control: if the model prints <tool_call> on BOTH the answer turn and its re-ask,
    // <tool_call> is NEVER shipped as a done/success deliverable.
    const stubbornTurns: readonly Turn[] = [
      { calls: [{ name: "file-read", args: { path: "src/alpha.ts" } }] },
      { calls: [{ name: "file-read", args: { path: "src/beta.ts" } }] },
      { text: toolCallText },
      { text: toolCallText },
    ];
    const stubbornCaptured: CompletionRequest[] = [];
    const stubborn = await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "Read src/alpha.ts and src/beta.ts and summarize both.",
          availableToolSchemas: TOOLS,
          allToolSchemas: TOOLS,
          toolCallResolver: new NativeFCStrategy(),
          providerName: "ollama",
          modelId: "cogito:8b",
          contextProfile: { tier: "local", maxTokens: 32_768, explicitNumCtx: 32_768 },
          harness: resolveHarnessConfig({ budgetAnswerTurn: true }),
        },
        { maxIterations: 3, strategy: "reactive", kernelType: "react", taskId: "fix3-withheld-stubborn", modelId: "cogito:8b" },
      ).pipe(
        Effect.provide(Layer.mergeAll(scriptedLLM(stubbornTurns, stubbornCaptured), toolLayer, EventBusLive)),
        provideTestEnvelope,
      ),
    );
    expect(stubborn.output ?? "").not.toContain("<tool_call>");
    expect(stubborn.status).not.toBe("done");
    expect(answerTurnReaskDue(stubborn.steps)).toBe(false);
  }, 20000);
});

describe("Fix 4: broken-tool-exit returns null whenever state.status !== 'thinking'", () => {
  const tenFailures = Array.from({ length: 10 }, (_, i) =>
    makeStep("observation", `web-search error #${i}`, {
      toolCallId: `c${i}`,
      observationResult: makeObservationResult("web-search", false, `web-search error #${i}`),
    }),
  );

  it("reproduces 01MAX9NMHZ6D5C7H2E7VKT37M9: returns null when failureStreak >= 10 and state.status === 'acting', fires when state.status === 'thinking'", async () => {
    const input = makeKernelInput({
      task: "Search the web for latest benchmarks.",
      requiredTools: ["web-search"],
      availableToolSchemas: TOOLS,
      allToolSchemas: TOOLS,
    });
    const options: KernelRunOptions = makeKernelRunOptions({ maxIterations: 20, taskId: "fix4-broken-acting" });

    // When think just queued valid native tool calls -> state.status === "acting": MUST return null!
    const actingState = makeKernelState({
      status: "acting",
      iteration: 11,
      steps: tenFailures,
      meta: {
        pendingToolCalls: [{ id: "call-11-0", name: "file-read", arguments: { path: "src/alpha.ts" } }],
      },
    } as never);
    const actingExit = await Effect.runPromise(
      proposeBrokenToolExit({ state: actingState, input, options }).pipe(Effect.provide(EventBusLive)),
    );
    expect(actingExit).toBeNull();

    // Non-thinking statuses all return null
    for (const status of ["observing", "evaluating", "done", "failed"] as const) {
      const s = makeKernelState({ status, iteration: 11, steps: tenFailures } as never);
      const res = await Effect.runPromise(
        proposeBrokenToolExit({ state: s, input, options }).pipe(Effect.provide(EventBusLive)),
      );
      expect(res).toBeNull();
    }

    // When status === "thinking" -> MUST still propose the required_tool_quota exit!
    const thinkingState = makeKernelState({
      status: "thinking",
      iteration: 11,
      steps: tenFailures,
    } as never);
    const thinkingExit = await Effect.runPromise(
      proposeBrokenToolExit({ state: thinkingState, input, options }).pipe(Effect.provide(EventBusLive)),
    );
    expect(thinkingExit).not.toBeNull();
    expect(thinkingExit!.decision).toBe("accept");
    expect(thinkingExit!.state.status).toBe("failed");
    expect(thinkingExit!.state.meta.terminalSite).toBe("broken-tool-exit");
    expect(thinkingExit!.state.error).toContain("Required tool unavailable: web-search (failed 10 consecutive attempts)");
  }, 15000);
});
