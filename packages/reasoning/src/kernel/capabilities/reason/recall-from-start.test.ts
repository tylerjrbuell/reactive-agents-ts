// Run: bun test packages/reasoning/src/kernel/capabilities/reason/recall-from-start.test.ts --timeout 15000
//
// Recall from start (harness.recallFromStart, opt-in, 2026-12-02).
//
// Efficiency census 2026-12-02 (wiki/Research/Harness-Reports/2026-12-02-efficiency-waste-census.md
// §3): on the local tiers nearly every tool-list prefix break is `recall`
// joining the wire list after the first tool runs (cogito 124/144, gemma
// 76/76, qwen3:14b 102/112, qwen3:4b 43/43). Their calibrations say
// `observationHandling: "uses-recall"`, which forces the recall overflow gate
// on, so recall joins every such run. Listing it from the first think call
// keeps the tool list byte-stable; a recall read made before anything is
// stored is refused with the readiness rule's own text.
//
// Pins:
//   1. RESOLVER: on, recall is listed on turn 0 with its reason; off, hidden.
//   2. WIRING: calibrated uses-recall + on: the FC array is identical across
//      turns; off: recall joins on turn 1 (the census break). Uncalibrated + on:
//      byte-identical to off (the predicate narrows to where recall joins anyway).
//   3. CALL TIME: on, an early recall read is refused; a write, or a read after a
//      tool ran, is not. Off: no readiness refusal.
//   4. EVENT: one `guard-fired` (`recall-from-start`) on the turn it acts.

import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option, Ref, Stream } from "effect";
import { LLMService, type ModelCalibration, type StreamEvent } from "@reactive-agents/llm-provider";
import { NativeFCDriver, type ToolCallSpec } from "@reactive-agents/tools";
import { EventBus, EventBusLive, rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { makeRunToolStoresSync, runToolStoresSlot } from "@reactive-agents/tools/internal/run-slots";
import { resolveToolSurface, recallFromStartActive, RECALL_FROM_START_GUARD, RECALL_FROM_START_REASON, type ToolSurfaceInputs } from "./tool-surface.js";
import { handleThinking } from "./think.js";
import { gateTurnToolCalls } from "../decide/tool-call-refusals.js";
import { resolveHarnessConfig } from "../../../harness-config.js";
import {
  initialKernelState,
  noopHooks,
  transitionState,
  type KernelContext,
  type KernelInput,
  type KernelState,
} from "../../state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../context/context-profile.js";
import type { ToolSchema } from "../attend/tool-formatting.js";

const ON = resolveHarnessConfig({ recallFromStart: true });
const OFF = resolveHarnessConfig({});
// The shipped local calibrations' shape (llm-provider/src/calibrations/qwen3-4b.json).
const USES_RECALL: ModelCalibration = {
  modelId: "test-local",
  calibratedAt: "2026-12-02T00:00:00.000Z",
  probeVersion: 2,
  runsAveraged: 1,
  steeringCompliance: "hybrid",
  parallelCallCapability: "reliable",
  observationHandling: "uses-recall",
  systemPromptAttention: "strong",
  optimalToolResultChars: 2000,
  toolCallDialect: "native-fc",
};

const schema = (name: string, scope?: "domain"): ToolSchema =>
  ({ name, description: `${name} tool`, parameters: [], ...(scope ? { scope } : {}) }) as ToolSchema;

// ─── 1. Resolver ─────────────────────────────────────────────────────────────

const surfaceInputs = (over: Partial<ToolSurfaceInputs> = {}): ToolSurfaceInputs => ({
  augmented: [schema("file-read"), schema("file-write"), schema("recall", "domain")],
  finalAnswerSchema: schema("final-answer"),
  lazyMode: true,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [],
  relevantTools: [],
  allowedTools: [],
  toolsUsed: [],
  discovered: [],
  gateBlockedTools: [],
  missingRequiredTools: [],
  pruneMinTools: 15,
  taskText: "Read data.csv and write mean.txt.",
  harness: ON,
  iteration: 0,
  ...over,
});
const names = (xs: readonly { readonly name: string }[]) => xs.map((t) => t.name);

describe("RESOLVER: recall listed from the first turn", () => {
  it("on: recall is visible before any tool ran, and says why", () => {
    const s = resolveToolSurface(surfaceInputs({ recallFromStart: true }));
    expect(names(s.visible)).toContain("recall");
    expect(s.reasons.get("recall")?.startsWith(RECALL_FROM_START_REASON)).toBe(true);
  });

  it("default (HIL R2): recall ships stably from turn 0 even without explicit flag", () => {
    const s = resolveToolSurface(surfaceInputs({ harness: OFF }));
    expect(names(s.visible)).toContain("recall");
    expect(s.reasons.get("recall")?.startsWith(RECALL_FROM_START_REASON)).toBe(true);
  });

  it("on: once a tool ran the surface equals the default one", () => {
    const on = resolveToolSurface(surfaceInputs({ recallFromStart: true, toolsUsed: ["file-read"] }));
    const off = resolveToolSurface(surfaceInputs({ harness: OFF, toolsUsed: ["file-read"] }));
    expect(names(on.visible)).toEqual(names(off.visible));
    expect(on.reasons.get("recall")).toBe(off.reasons.get("recall"));
  });

  it("the predicate: switch on AND calibration keeps recall on the wire", () => {
    expect(recallFromStartActive(ON, "uses-recall")).toBe(true);
    expect(recallFromStartActive(ON, undefined)).toBe(false);
    expect(recallFromStartActive(ON, "needs-inline-facts")).toBe(false);
    expect(recallFromStartActive(OFF, "uses-recall")).toBe(false);
  });
});

// ─── 2. Wiring: the FC array across think turns ──────────────────────────────

const cannedStreamEvents: readonly StreamEvent[] = [
  { type: "text_delta", text: "Thinking." },
  { type: "content_complete", content: "Thinking." },
  { type: "usage", usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12, estimatedCost: 0 } },
];

let capturedFC: string[] = [];
const stubLLM = Layer.succeed(LLMService, {
  complete: () =>
    Effect.succeed({
      content: "ok",
      stopReason: "end_turn",
      usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12, estimatedCost: 0 },
      model: "test-model",
    }) as never,
  stream: (req: unknown) => {
    capturedFC = ((req as { tools?: readonly { name?: string }[] })?.tools ?? []).map((t) => t.name ?? "");
    return Effect.succeed(Stream.fromIterable(cannedStreamEvents) as never);
  },
  completeStructured: () => Effect.succeed({ ok: true }) as never,
  embed: () => Effect.succeed([]),
  countTokens: () => Effect.succeed(0),
  getModelConfig: () => Effect.succeed({} as never),
  getStructuredOutputCapabilities: () => Effect.succeed({} as never),
  capabilities: () => Effect.succeed({} as never),
} as never);

const inRun = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  const stores = makeRunToolStoresSync();
  return Effect.zipRight(Ref.set(stores.discoveredTools, new Set<string>()), effect).pipe(
    withRunScope(rootContext("recall-from-start", "agent"), bindRun(runToolStoresSlot, stores)),
  );
};

const contextFor = (input: KernelInput): KernelContext => ({
  input,
  profile: CONTEXT_PROFILES.local,
  compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
  toolService: Option.none(),
  hooks: noopHooks,
  toolCallingDriver: new NativeFCDriver(),
  memoryService: Option.none(),
});

type Guard = { guard: string; outcome: string };
/** One think turn: the FC tool names the model received, the next state, and the guard events. */
const turn = async (state: KernelState, input: KernelInput): Promise<{ fc: string[]; state: KernelState; guards: Guard[] }> => {
  capturedFC = [];
  const guards: Guard[] = [];
  const next = await Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => { guards.push(e); }));
      return yield* handleThinking(state, contextFor(input)).pipe(inRun);
    }).pipe(Effect.provide(Layer.merge(stubLLM, EventBusLive))),
  );
  return { fc: capturedFC, state: next, guards };
};

const TOOLS = [
  { name: "file-read", description: "Read a file.", parameters: [] },
  { name: "file-write", description: "Write a file.", parameters: [] },
  { name: "recall", description: "Notes.", parameters: [], scope: "domain" as const },
];
/** `null` calibration = an uncalibrated model. */
const passInput = (harness = ON, calibration: ModelCalibration | null = USES_RECALL): KernelInput => ({
  task: "Read data.csv and write mean.txt.",
  availableToolSchemas: TOOLS,
  allToolSchemas: TOOLS,
  harness,
  ...(calibration !== null ? { calibration } : {}),
});
const freshState = (): KernelState => ({
  ...initialKernelState({ strategy: "reactive", kernelType: "reactive", maxIterations: 8 }),
  messages: [{ role: "user" as const, content: "Read data.csv and write mean.txt." }],
});
const afterAct = (s: KernelState, tool: string): KernelState =>
  transitionState(s, { toolsUsed: new Set([...s.toolsUsed, tool]), iteration: s.iteration + 1, status: "thinking" });

describe("WIRING: the tool list across turns", () => {
  it("default (HIL R2), calibrated uses-recall: recall ships stably from turn 0 so the FC array never mutates", async () => {
    const t0 = await turn(freshState(), passInput(OFF));
    const t1 = await turn(afterAct(t0.state, "file-read"), passInput(OFF));
    expect(t0.fc).toContain("recall");
    expect(t1.fc).toEqual(t0.fc);
  });

  it("on, calibrated uses-recall: the FC array is identical across turns", async () => {
    const t0 = await turn(freshState(), passInput());
    const t1 = await turn(afterAct(t0.state, "file-read"), passInput());
    const t2 = await turn(afterAct(t1.state, "file-write"), passInput());
    expect(t0.fc).toContain("recall");
    expect(t1.fc).toEqual(t0.fc);
    expect(t2.fc).toEqual(t0.fc);
  });

  it("on, uncalibrated: byte-identical to off (recall joins only on a surfaced key there)", async () => {
    const on = await turn(freshState(), passInput(ON, null));
    const off = await turn(freshState(), passInput(OFF, null));
    expect(on.fc).toEqual(off.fc);
    expect(on.guards.filter((g) => g.guard === RECALL_FROM_START_GUARD)).toHaveLength(0);
  });

  it("file-backed spillover with 0 prior recall calls hides recall on Turn 0 unless explicitly opted in", async () => {
    const fileSpill = resolveHarnessConfig({
      observationMasking: { enabled: true, spillover: { enabled: true } },
    });
    const gated = await turn(freshState(), passInput(fileSpill, null));
    expect(gated.fc).not.toContain("recall");
    const explicit = await turn(freshState(), { ...passInput(fileSpill, null), requiredTools: ["recall"] });
    expect(explicit.fc).toContain("recall");
  });

  it("EVENT: on records one activation on the turn recall is listed early, none after", async () => {
    const t0 = await turn(freshState(), passInput());
    expect(t0.guards.filter((g) => g.guard === RECALL_FROM_START_GUARD)).toEqual([
      expect.objectContaining({ guard: RECALL_FROM_START_GUARD, outcome: "redirect" }),
    ]);
    const t1 = await turn(afterAct(t0.state, "file-read"), passInput());
    expect(t1.guards.filter((g) => g.guard === RECALL_FROM_START_GUARD)).toHaveLength(0);
    const off = await turn(freshState(), passInput(OFF));
    expect(off.guards.filter((g) => g.guard === RECALL_FROM_START_GUARD)).toHaveLength(0);
  });
});

// ─── 3. Call time: an early recall read is refused ───────────────────────────

const call = (name: string, args: Record<string, unknown> = {}): ToolCallSpec => ({ id: `c-${name}`, name, arguments: args });

describe("CALL TIME: recall before anything is stored", () => {
  it("on: a recall read on turn 0 is refused with what to do first", async () => {
    const g = await Effect.runPromise(gateTurnToolCalls(freshState(), passInput(), [call("recall", { key: "x" })]));
    expect(g.effective).toHaveLength(0);
    expect(g.refused.map((r) => r.kind)).toEqual(["not-ready"]);
    expect(g.refused[0]!.reason).toContain("recall(key, content)");
  });

  it("on: a recall write is always ready; other tools are never readiness-checked", async () => {
    const g = await Effect.runPromise(
      gateTurnToolCalls(freshState(), passInput(), [call("recall", { key: "k", content: "note" }), call("file-read", { path: "a" })]),
    );
    expect(names(g.effective)).toEqual(["recall", "file-read"]);
    expect(g.refused).toHaveLength(0);
  });

  it("on: after a tool ran, a recall read runs", async () => {
    const g = await Effect.runPromise(gateTurnToolCalls(afterAct(freshState(), "file-read"), passInput(), [call("recall", { key: "x" })]));
    expect(g.refused).toHaveLength(0);
  });

  it("default (HIL R2): premature blind recall read is also refused with not-ready", async () => {
    const g = await Effect.runPromise(gateTurnToolCalls(freshState(), passInput(OFF), [call("recall", { key: "x" })]));
    expect(g.refused.map((r) => r.kind)).toEqual(["not-ready"]);
  });
});
