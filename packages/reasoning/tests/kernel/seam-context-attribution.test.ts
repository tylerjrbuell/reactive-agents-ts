/**
 * seam-context-attribution.test.ts — per-call context attribution (context
 * economy system map §8).
 *
 * Every LLM exchange the kernel publishes carries a `callId`, the window it
 * resolved (with its source), a tool-schema manifest (bodies only when the
 * ordered-body hash changes) and the think request's section sizes and
 * context changes. Tool calls and rendered signals cite the `callId` of the
 * request that produced them. Read back through the `trace` readers.
 *
 * RED-ON-CUT (each pin names its cut):
 *   - `...exchangeAttribution(args)` in diagnostics emitLLMExchange   -> callId/toolSchemas absent
 *   - `hash !== previousHash` in buildToolSchemaManifest              -> second exchange carries bodies
 *   - `lastToolSchemaHash: toolSchemas.hash` in prepare               -> second exchange carries bodies
 *   - `...llmCallIdOf(state)` in kernel-hooks onAction                -> tool-call-start has no llmCallId
 *   - `spilled` read in observedChanges                               -> no `spilled` change
 *   - `withCallId` in observable-llm                                  -> un-mediated exchange has no callId
 */
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import {
  LLMService,
  TestLLMServiceLayer,
  type CompletionResponse,
  type LLMMessage,
  type StreamEvent,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { ToolService, createToolsLayer } from "@reactive-agents/tools";
import {
  exchangeByCallId,
  resolveToolSchemaBodies,
  toTraceEvent,
  type LLMExchangeEvent,
  type TraceEvent,
} from "@reactive-agents/trace";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import {
  buildContextAttribution,
  buildToolSchemaManifest,
  HARNESS_TAIL_CAP,
  takeContextChanges,
} from "../../src/kernel/capabilities/reason/context-attribution.js";
import { resolveContextWindowSize } from "../../src/kernel/utils/context-window-fallback.js";
import { initialKernelState } from "../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { emptyTrace } from "../../src/assembly/trace.js";
import { registerPostureSignal, stampPostureRendered } from "../../src/kernel/policy/run-posture.js";
import { resolveCapability } from "../../src/assembly/capability.js";

const addTool = {
  name: "add",
  description: "Add two numbers together",
  parameters: [
    { name: "a", type: "number" as const, description: "First number", required: true },
    { name: "b", type: "number" as const, description: "Second number", required: true },
  ],
  riskLevel: "low" as const,
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "function" as const,
};

const toTrace = (raw: readonly AgentEvent[]): readonly TraceEvent[] =>
  raw.flatMap((e, i) => {
    const t = toTraceEvent(e, i);
    return t ? [t] : [];
  });

const exchanges = (t: readonly TraceEvent[]): LLMExchangeEvent[] =>
  t.flatMap((e) => (e.kind === "llm-exchange" ? [e] : []));

/** A scripted reactive run (tool call, then answer) through the observable LLM; returns the normalized trace. */
async function scriptedRun(): Promise<{ readonly trace: readonly TraceEvent[]; readonly raw: readonly AgentEvent[] }> {
  const llm = makeObservableLLM().pipe(
    Layer.provide(
      TestLLMServiceLayer([
        { match: "Add the numbers", toolCall: { name: "add", args: { a: 2, b: 3 } } },
        { text: "FINAL ANSWER: 5" },
      ]),
    ),
  );
  const program = Effect.gen(function* () {
    const events = yield* Ref.make<AgentEvent[]>([]);
    const bus = yield* EventBus;
    yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
    const tools = yield* ToolService;
    yield* tools.register(addTool, (args) => Effect.succeed((args.a as number) + (args.b as number)));
    yield* executeReactive({
      taskDescription: "Add the numbers 2 and 3",
      taskType: "computation",
      memoryContext: "",
      availableTools: ["add"],
      config: {
        ...defaultReasoningConfig,
        strategies: { ...defaultReasoningConfig.strategies, reactive: { maxIterations: 4, temperature: 0.7 } },
      },
    });
    const raw = yield* Ref.get(events);
    return { raw, trace: toTrace(raw) };
  });
  return Effect.runPromise(
    provideTestEnvelope(
      program.pipe(Effect.provide(Layer.mergeAll(llm, createToolsLayer(), EventBusLive))),
    ) as Effect.Effect<{ readonly trace: readonly TraceEvent[]; readonly raw: readonly AgentEvent[] }, never, never>,
  );
}

describe("context attribution — a scripted kernel run, read back through the trace", () => {
  it("each exchange carries callId, toolSchemas and context; tool calls cite their exchange", async () => {
    const { trace } = await scriptedRun();
    const xs = exchanges(trace).filter((e) => e.purpose === "think");
    expect(xs.length).toBeGreaterThanOrEqual(2);

    // Every think exchange: a unique callId, a manifest and the section record.
    const ids = xs.map((e) => e.callId);
    for (const id of ids) expect(typeof id).toBe("string");
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of xs) {
      expect(e.toolSchemas?.hash).toMatch(/^[0-9a-f]{16}$/);
      const sections = e.context?.sections ?? [];
      expect(sections.some((s) => s.section === "persona" && s.chars > 0)).toBe(true);
      expect(sections.some((s) => s.section === "task" && s.items === 1)).toBe(true);
      for (const s of sections) expect(s.tokenSource).toBe("estimate");
    }

    // The first request ships the add schema with its body.
    const first = xs[0]!;
    expect(first.toolSchemas?.tools.map((t) => t.name)).toContain("add");
    const add = first.toolSchemas!.tools.find((t) => t.name === "add")!;
    expect(add.wireChars).toBeGreaterThan(0);
    expect(add.tokenSource).toBe("estimate");
    expect(first.toolSchemas?.bodies?.map((b) => b.name)).toContain("add");

    // A later request with the same surface omits the bodies; the reader resolves them.
    const sameSurface = xs.slice(1).find((e) => e.toolSchemas?.hash === first.toolSchemas?.hash);
    expect(sameSurface).toBeDefined();
    expect(sameSurface!.toolSchemas?.bodies).toBeUndefined();
    expect(resolveToolSchemaBodies(trace, sameSurface!.callId!)?.map((b) => b.name)).toContain("add");

    // The tool call links to the exchange whose response requested it.
    const start = trace.find((e) => e.kind === "tool-call-start" && e.toolName === "add");
    expect(start?.kind).toBe("tool-call-start");
    const llmCallId = start?.kind === "tool-call-start" ? start.llmCallId : undefined;
    expect(llmCallId).toBe(first.callId);
    const linked = exchangeByCallId(trace, llmCallId!);
    expect(linked?.response.toolCalls?.map((c) => c.name)).toContain("add");
    const end = trace.find((e) => e.kind === "tool-call-end" && e.toolName === "add");
    expect(end?.kind === "tool-call-end" ? end.llmCallId : undefined).toBe(first.callId);
  }, 20_000);

  it("reports per-exchange trace bytes (growth bound: bodies once, no message text copied)", async () => {
    const { trace, raw } = await scriptedRun();
    const xs = exchanges(trace).filter((e) => e.purpose === "think");
    const bytes = xs.map((e) => JSON.stringify(e).length);
    const stripped = xs.map((e) => {
      const { callId: _c, contextWindow: _w, toolSchemas: _t, context: _x, ...rest } = e;
      return JSON.stringify(rest).length;
    });
    // The attribution adds at most the first manifest's bodies plus small records.
    for (let i = 1; i < xs.length; i++) {
      if (xs[i]!.toolSchemas?.bodies === undefined) expect(bytes[i]! - stripped[i]!).toBeLessThan(2_000);
    }
    expect(raw.length).toBeGreaterThan(0);
    console.info(`[context-attribution] per-exchange bytes before=${JSON.stringify(stripped)} after=${JSON.stringify(bytes)}`);
  }, 20_000);
});

describe("context attribution — units", () => {
  const wire = [{ name: "add", description: "Add", inputSchema: { type: "object", properties: {}, required: [] } }];

  it("a manifest carries bodies only when its hash differs from the previous one", () => {
    const first = buildToolSchemaManifest(wire, undefined);
    expect(first.bodies).toHaveLength(1);
    expect(first.tools[0]).toMatchObject({ name: "add", wireChars: JSON.stringify(wire[0]).length, tokenSource: "estimate" });
    const again = buildToolSchemaManifest(wire, first.hash);
    expect(again.hash).toBe(first.hash);
    expect(again.bodies).toBeUndefined();
    const changed = buildToolSchemaManifest([{ ...wire[0]!, description: "Add two" }], first.hash);
    expect(changed.hash).not.toBe(first.hash);
    expect(changed.bodies).toHaveLength(1);
  });

  it("sections split task, history, tool results, standing frame and guidance by message", () => {
    const frame = "Standing frame: 1 of 2 done";
    const messages: LLMMessage[] = [
      { role: "user", content: "Do the task" },
      { role: "assistant", content: "ok" },
      { role: "tool", toolCallId: "t1", content: "42" },
      { role: "user", content: `next\n\n${frame}` },
      { role: "user", content: "Guidance: finish" },
    ];
    const a = buildContextAttribution(
      { systemParts: [{ section: "persona", text: "You are an agent." }], standingFrame: frame, guidanceText: "Guidance: finish", changes: [] },
      messages,
    );
    const by = new Map(a.sections.map((s) => [s.section, s]));
    expect(by.get("persona")?.chars).toBe("You are an agent.".length);
    expect(by.get("task")).toMatchObject({ chars: "Do the task".length, items: 1 });
    expect(by.get("tool-results")).toMatchObject({ chars: 2, items: 1 });
    expect(by.get("history")).toMatchObject({ chars: "ok".length + "next\n\n".length, items: 2 });
    expect(by.get("standing-frame")?.chars).toBe(frame.length);
    expect(by.get("guidance")?.chars).toBe("Guidance: finish".length);
    expect(a.changes).toBeUndefined();
  });

  describe("harnessTail (GH #356: the tail whole, kept from the end)", () => {
    const attribute = (frame: string) =>
      buildContextAttribution(
        { systemParts: [], standingFrame: frame, guidanceText: null, changes: [] },
        [{ role: "user", content: "Do the task" }, { role: "user", content: `next\n\n${frame}` }],
      );

    it("a short tail is recorded verbatim", () => {
      const frame = "Steps: 1 of 2 done\nMeter: 40% context used";
      expect(attribute(frame).harnessTail).toBe(frame);
    });

    it("a tail over 2000 chars is recorded whole and ends with the meter line", () => {
      const meter = "Meter: 91% context used, 3 iterations left";
      const frame = `${"Remaining step detail. ".repeat(120)}\n${meter}`;
      expect(frame.length).toBeGreaterThan(2_000);
      const tail = attribute(frame).harnessTail;
      expect(tail).toBe(frame);
      expect(tail!.endsWith(meter)).toBe(true);
    });

    it("a tail over HARNESS_TAIL_CAP keeps the end, exactly cap chars", () => {
      const meter = "Meter: 99% context used";
      const frame = `${"x".repeat(HARNESS_TAIL_CAP + 500)}\n${meter}`;
      const tail = attribute(frame).harnessTail;
      expect(HARNESS_TAIL_CAP).toBe(4_000);
      expect(tail).toHaveLength(HARNESS_TAIL_CAP);
      expect(tail).toBe(frame.slice(-HARNESS_TAIL_CAP));
      expect(tail!.endsWith(meter)).toBe(true);
    });

    it("no tail leaves the key absent", () => {
      const a = attribute("");
      expect("harnessTail" in a).toBe(false);
    });
  });

  it("a spill on an observation step is reported once as a `spilled` change", () => {
    const capability = resolveCapability({ window: 8_000, outputBudget: 1_000, dialect: "native-fc", tier: "mid" });
    const action = makeStep("action", "add({})", { toolUsed: "add" });
    const obs = makeStep("observation", "5", { spilled: [{ key: "_tool_result_1", chars: 900_000 }] });
    const state = { ...initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 4 }), steps: [action, obs] };
    const first = takeContextChanges(state, emptyTrace(capability));
    expect(first.changes).toEqual([
      { change: "spilled", section: "tool-results", ref: "_tool_result_1", tool: "add", charsBefore: 900_000 },
    ]);
    const second = takeContextChanges(first.state, emptyTrace(capability));
    expect(second.changes).toEqual([]);
  });

  it("a rendered signal cites the request that carried it (signal-rendered.llmCallId)", async () => {
    const raw = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
        const base = initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 4 });
        const opened = yield* registerPostureSignal(base, "plan");
        yield* stampPostureRendered(opened!.state, opened!.signalId, "Guidance: plan only", "call-7");
        return yield* Ref.get(events);
      }).pipe(Effect.provide(EventBusLive)),
    );
    const rendered = toTrace(raw).flatMap((e) => (e.kind === "signal-rendered" ? [e] : []));
    expect(rendered).toHaveLength(1);
    expect(rendered[0]!.llmCallId).toBe("call-7");
  });

  it("the window names the input that won", () => {
    expect(resolveContextWindowSize(32_768, "ollama", "qwen3:4b")).toEqual({ tokens: 32_768, source: "provider" });
    expect(resolveContextWindowSize(undefined, "ollama", "qwen3:4b")).toBeUndefined();
    expect(resolveContextWindowSize(undefined, "test", "not-a-known-model-xyz", 8_000)).toEqual({ tokens: 8_000, source: "declared" });
    // No row and nothing declared: the capability fallback window, marked as a guess.
    expect(resolveContextWindowSize(undefined, "openai", "zz-unknown-model-xyz")?.source).toBe("estimated");
    expect(resolveContextWindowSize(undefined, "unknown", "zz-unknown-model-xyz")).toBeUndefined();
  });
});

describe("context attribution — un-mediated calls", () => {
  it("an exchange with no caller callId gets one fallback id shared by its emits", async () => {
    const response: CompletionResponse = {
      content: "ok",
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 },
      model: "m",
      resolvedParams: { contextWindow: 4_096 },
    };
    const streamEvents: readonly StreamEvent[] = [{ type: "content_complete", content: "ok" }];
    const inner = Layer.succeed(
      LLMService,
      LLMService.of({
        complete: () => Effect.succeed(response),
        stream: () => Effect.succeed(Stream.fromIterable(streamEvents)),
        completeStructured: () => Effect.die("unused"),
        embed: () => Effect.succeed([]),
        countTokens: () => Effect.succeed(0),
        getModelConfig: () => Effect.succeed({ provider: "test", model: "m" }),
        getStructuredOutputCapabilities: () => Effect.die("unused"),
        capabilities: () => Effect.die("unused"),
      }),
    );
    const published = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
        const llm = yield* LLMService;
        yield* llm.complete({ model: "m", messages: [{ role: "user", content: "hi" }] });
        yield* llm.complete({ model: "m", messages: [{ role: "user", content: "hi" }] });
        return yield* Ref.get(events);
      }).pipe(Effect.provide(Layer.merge(makeObservableLLM().pipe(Layer.provide(inner)), EventBusLive))),
    );
    const xs = published.flatMap((e) => (e._tag === "LLMExchangeEmitted" ? [e] : []));
    const ids = xs.map((e) => e.callId);
    expect(ids).toHaveLength(2);
    // The provider's own resolved window, labelled as such.
    expect(xs[0]!.contextWindow).toEqual({ tokens: 4_096, source: "provider" });
    for (const id of ids) expect(typeof id).toBe("string");
    expect(ids[0]).not.toBe(ids[1]);
  });
});
