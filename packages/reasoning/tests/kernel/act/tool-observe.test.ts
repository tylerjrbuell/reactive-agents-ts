import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option, Ref } from "effect";
import { LLMService, type CompletionRequest } from "@reactive-agents/llm-provider";
import { HarnessPipeline, RegistrationHarness } from "@reactive-agents/core";
import type {
  KernelStateLike,
  LedgerEntryAppendedEvent,
  LifecycleFailurePayload,
  ObservationStepLike,
} from "@reactive-agents/core";
import { executeToolAndObserve } from "../../../src/kernel/capabilities/act/tool-observe.js";
import { ledgerEntriesForEvent, type RunLedger } from "../../../src/kernel/ledger/run-ledger.js";
import type {
  EventBusInstance,
  ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";

const syntheticState: KernelStateLike = {
  taskId: "test-task",
  strategy: "react",
  kernelType: "react",
  steps: [],
  toolsUsed: new Set<string>(),
  iteration: 0,
  tokens: 0,
  status: "acting",
  output: null,
  error: null,
  meta: {},
};

// Minimal ToolService stub: echoes args, success=true unless toolName === "boom".
function stubToolService(): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: (req) =>
      req.toolName === "boom"
        ? Effect.fail(new Error("kaboom"))
        : Effect.succeed({ success: true, result: { ok: req.toolName } }),
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: () => Effect.succeed([]),
  });
}

// Run an Effect whose only remaining requirement is LLMService — never reached
// because extractFactsLLM is off, so no LLM service is provided.
const runNoLLM = <A>(eff: Effect.Effect<A, never, never>): Promise<A> =>
  Effect.runPromise(eff);

// Build a recording pipeline using the public RegistrationHarness → HarnessPipeline
// path (HarnessPipeline has no public mutation method; taps register via the harness).
function recordingPipeline(): {
  pipeline: HarnessPipeline;
  observations: ObservationStepLike[];
  failures: LifecycleFailurePayload[];
} {
  const observations: ObservationStepLike[] = [];
  const failures: LifecycleFailurePayload[] = [];
  const rh = new RegistrationHarness();
  rh.tap("observation.tool-result", (step) => {
    observations.push(step);
  });
  rh.tap("lifecycle.failure", (payload) => {
    failures.push(payload);
  });
  return { pipeline: new HarnessPipeline(rh._collected), observations, failures };
}

describe("executeToolAndObserve", () => {
  it("fires observation.tool-result through the pipeline", async () => {
    const { pipeline, observations } = recordingPipeline();

    const result = await runNoLLM(
      executeToolAndObserve(
        stubToolService(),
        { toolName: "web-search", args: { query: "x" } },
        { iteration: 1, phase: "act", strategy: "react", state: syntheticState, callId: "c1" },
        { pipeline, extractFactsLLM: false },
      ),
    );

    expect(result.success).toBe(true);
    expect(observations.length).toBe(1);
    const obsResult = observations[0]?.metadata?.observationResult as
      | { toolName?: string }
      | undefined;
    expect(obsResult?.toolName).toBe("web-search");
    expect(result.obsStep.metadata?.observationResult?.toolName).toBe("web-search");
    expect(result.obsStep.metadata?.toolCallId).toBe("c1");
  });

  it("fires lifecycle.failure on tool error", async () => {
    const { pipeline, failures } = recordingPipeline();

    const result = await runNoLLM(
      executeToolAndObserve(
        stubToolService(),
        { toolName: "boom", args: {} },
        { iteration: 2, phase: "act", strategy: "react", state: syntheticState, callId: "c2" },
        { pipeline, extractFactsLLM: false },
      ),
    );

    expect(result.success).toBe(false);
    expect(failures.length).toBe(1);
    expect(failures[0]?.reason).toBe("tool-error");
  });

  it("no-ops tag emission when pipeline is absent (still builds obsStep)", async () => {
    const result = await runNoLLM(
      executeToolAndObserve(
        stubToolService(),
        { toolName: "web-search", args: { query: "x" } },
        { iteration: 1, phase: "act", strategy: "react", state: syntheticState, callId: "c3" },
        { extractFactsLLM: false },
      ),
    );
    expect(result.obsStep.type).toBe("observation");
    expect(result.success).toBe(true);
  });

  it("returns a failed observation when ToolService is None", async () => {
    const noneService: Option.Option<ToolServiceInstance> = Option.none();
    const result = await runNoLLM(
      executeToolAndObserve(
        noneService,
        { toolName: "web-search", args: {} },
        { iteration: 1, phase: "act", strategy: "react", state: syntheticState, callId: "c4" },
        { extractFactsLLM: false },
      ),
    );
    expect(result.success).toBe(false);
    expect(result.content).toContain("ToolService is not available");
  });
});

// D9 P7 — a strategy's ledger sink growth is ANNOUNCED live. plan-execute and
// blueprint have no kernel tap; without this their tool facts reached only the
// final result and the live checklist (Cortex) never saw the run.
describe("executeToolAndObserve — ledger sink announce", () => {
  const recordingBus = (): { bus: Option.Option<EventBusInstance>; events: LedgerEntryAppendedEvent[] } => {
    const events: LedgerEntryAppendedEvent[] = [];
    const bus: EventBusInstance = {
      publish: (event) =>
        Effect.sync(() => {
          const ev = event as { readonly _tag?: unknown };
          if (ev._tag === "LedgerEntryAppended") events.push(event as LedgerEntryAppendedEvent);
        }),
    };
    return { bus: Option.some(bus), events };
  };

  it("announces the tool-invocation + tool-result pair it mints into the sink", async () => {
    const { bus, events } = recordingBus();
    const ledger = await runNoLLM(
      Effect.gen(function* () {
        const sink = yield* Ref.make<RunLedger>([]);
        yield* executeToolAndObserve(
          stubToolService(),
          { toolName: "web-search", args: { query: "x" } },
          { iteration: 3, phase: "act", strategy: "plan-execute", state: syntheticState, callId: "c5" },
          { extractFactsLLM: false, ledgerSink: sink, eventBus: bus, taskId: "t-sink", agentId: "a-sink" },
        );
        return yield* Ref.get(sink);
      }),
    );
    expect(ledger.map((e) => e.kind)).toEqual(["tool-invocation", "tool-result"]);
    expect(events.length).toBe(1);
    expect(events[0]?.taskId).toBe("t-sink");
    expect(events[0]?.agentId).toBe("a-sink");
    expect(events[0]?.entries).toEqual(ledgerEntriesForEvent(ledger));
  });

  it("publishes no ledger event without a sink (kernel path announces via its own tap)", async () => {
    const { bus, events } = recordingBus();
    await runNoLLM(
      executeToolAndObserve(
        stubToolService(),
        { toolName: "web-search", args: { query: "x" } },
        { iteration: 1, phase: "act", strategy: "react", state: syntheticState, callId: "c6" },
        { extractFactsLLM: false, eventBus: bus, taskId: "t-kernel" },
      ),
    );
    expect(events.length).toBe(0);
  });
});

describe("executeToolAndObserve — early returns emit ToolCallStarted/Completed when emitToolCallEvents is true", () => {
  const captureToolEvents = () => {
    const events: Array<{ readonly _tag: string; readonly callId?: string; readonly success?: boolean; readonly replaced?: string }> = [];
    const bus: EventBusInstance = {
      publish: (event) =>
        Effect.sync(() => {
          const ev = event as { readonly _tag?: string; readonly callId?: string; readonly success?: boolean; readonly replaced?: string };
          if (ev._tag === "ToolCallStarted" || ev._tag === "ToolCallCompleted") {
            events.push({ _tag: ev._tag, callId: ev.callId, success: ev.success, replaced: ev.replaced });
          }
        }),
    };
    return { bus: Option.some(bus), events };
  };

  it("policy block emits ToolCallStarted + ToolCallCompleted(replaced='tool-policy')", async () => {
    const { bus, events } = captureToolEvents();
    const res = await runNoLLM(
      executeToolAndObserve(
        stubToolService(),
        { toolName: "web-search", args: { query: "x" } },
        { iteration: 1, phase: "act", strategy: "plan-execute", state: syntheticState, callId: "c-pol" },
        { extractFactsLLM: false, emitToolCallEvents: true, eventBus: bus, taskId: "t1", allowedTools: ["file-read"] },
      ),
    );
    expect(res.success).toBe(false);
    expect(events).toEqual([
      { _tag: "ToolCallStarted", callId: "c-pol", success: undefined, replaced: undefined },
      { _tag: "ToolCallCompleted", callId: "c-pol", success: false, replaced: "tool-policy" },
    ]);
  });

  it("callBudget refusal emits ToolCallStarted + ToolCallCompleted(replaced='tool-policy')", async () => {
    const { bus, events } = captureToolEvents();
    const res = await runNoLLM(
      executeToolAndObserve(
        stubToolService(),
        { toolName: "web-search", args: { query: "x" } },
        { iteration: 1, phase: "act", strategy: "plan-execute", state: syntheticState, callId: "c-bud" },
        {
          extractFactsLLM: false,
          emitToolCallEvents: true,
          eventBus: bus,
          taskId: "t1",
          callBudget: { reserve: () => "cap reached" },
        },
      ),
    );
    expect(res.success).toBe(false);
    expect(events).toEqual([
      { _tag: "ToolCallStarted", callId: "c-bud", success: undefined, replaced: undefined },
      { _tag: "ToolCallCompleted", callId: "c-bud", success: false, replaced: "tool-policy" },
    ]);
  });

  it("missing ToolService emits ToolCallStarted + ToolCallCompleted(success=false)", async () => {
    const { bus, events } = captureToolEvents();
    const res = await runNoLLM(
      executeToolAndObserve(
        Option.none(),
        { toolName: "web-search", args: { query: "x" } },
        { iteration: 1, phase: "act", strategy: "plan-execute", state: syntheticState, callId: "c-none" },
        { extractFactsLLM: false, emitToolCallEvents: true, eventBus: bus, taskId: "t1" },
      ),
    );
    expect(res.success).toBe(false);
    expect(events).toEqual([
      { _tag: "ToolCallStarted", callId: "c-none", success: undefined, replaced: undefined },
      { _tag: "ToolCallCompleted", callId: "c-none", success: false, replaced: undefined },
    ]);
  });
});

// W6b-B: tool-observe threads taskId, iteration (with ctx.iteration fallback),
// and systemPrompt (with withEnvContext fallback) into extractObservationFacts.
describe("executeToolAndObserve — extractObservationFacts context threading (W6b-B)", () => {
  function largeResultToolService(): Option.Option<ToolServiceInstance> {
    return Option.some({
      execute: () => Effect.succeed({ success: true, result: "fact: 42; " + "x".repeat(1200) }),
      getTool: () => Effect.succeed({ parameters: [] }),
      listTools: () => Effect.succeed([]),
    });
  }

  function capturingLLMLayer(captured: CompletionRequest[]): Layer.Layer<LLMService> {
    const unused = (method: string) =>
      Effect.die(new Error(`LLMService.${method} is not used in tool-observe tests`));
    return Layer.succeed(LLMService, {
      complete: (req) => {
        captured.push(req);
        return Effect.succeed({
          content: "- fact: 42",
          stopReason: "end_turn" as const,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 },
          model: "test",
        });
      },
      stream: () => unused("stream"),
      completeStructured: () => unused("completeStructured"),
      embed: () => unused("embed"),
      countTokens: () => Effect.succeed(0),
      getModelConfig: () => unused("getModelConfig"),
      getStructuredOutputCapabilities: () => unused("getStructuredOutputCapabilities"),
      capabilities: () => unused("capabilities"),
    });
  }

  it("forwards taskId, config.iteration, and config.systemPrompt to extractObservationFacts", async () => {
    const captured: CompletionRequest[] = [];
    const llmLayer = capturingLLMLayer(captured);

    const res = await Effect.runPromise(
      executeToolAndObserve(
        largeResultToolService(),
        { toolName: "web-search", args: { query: "fact" } },
        { iteration: 2, phase: "act", strategy: "react", state: syntheticState, callId: "c-ext-1" },
        {
          extractFactsLLM: true,
          compression: { budget: 100, previewItems: 5, autoStore: false, codePreviewLines: 10 },
          taskId: "task-ext-1",
          iteration: 4,
          systemPrompt: "Kernel lastSystemPrompt prefix",
        },
      ).pipe(Effect.provide(llmLayer)),
    );

    expect(res.success).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.systemPrompt).toBe("Kernel lastSystemPrompt prefix");
    expect(captured[0]?.traceContext).toEqual({ taskId: "task-ext-1", iteration: 4 });
  });

  it("falls back to ctx.iteration and withEnvContext(undefined) when config.iteration and config.systemPrompt are omitted", async () => {
    const captured: CompletionRequest[] = [];
    const llmLayer = capturingLLMLayer(captured);

    const res = await Effect.runPromise(
      executeToolAndObserve(
        largeResultToolService(),
        { toolName: "web-search", args: { query: "fact" } },
        { iteration: 5, phase: "act", strategy: "react", state: syntheticState, callId: "c-ext-2" },
        {
          extractFactsLLM: true,
          compression: { budget: 100, previewItems: 5, autoStore: false, codePreviewLines: 10 },
          taskId: "task-ext-2",
        },
      ).pipe(Effect.provide(llmLayer)),
    );

    expect(res.success).toBe(true);
    expect(captured).toHaveLength(1);
    expect(typeof captured[0]?.systemPrompt).toBe("string");
    expect((captured[0]?.systemPrompt ?? "").length).toBeGreaterThan(0);
    expect(captured[0]?.traceContext).toEqual({ taskId: "task-ext-2", iteration: 5 });
  });
});
