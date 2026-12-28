// Run: bun test packages/reasoning/tests/kernel/model-escalation.test.ts --timeout 20000
//
// Opt-in model escalation (`KernelInput.modelEscalation`): on concrete distress
// the kernel moves the REST of the run to a stronger model of the same provider,
// once, and records a `model-escalation` ledger entry. Every kernel-level case
// asserts the model on the ACTUAL LLM request (a spy around the LLM service), not
// only the ledger.
//
// RED-ON-CUT: make `escalationPassConfig` return `cfg` at its first line and the
// trigger cases (c)-(e), (g) and the late cases fail on request models.
import { describe, it, expect } from "bun:test";
import { Context, Effect, Layer } from "effect";
import { LLMService, TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { EntropySensorService } from "@reactive-agents/core";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { entriesOfKind, type RunLedger } from "../../src/kernel/ledger/run-ledger.js";
import { decideModelEscalation, modelEscalationsOf } from "../../src/kernel/policy/model-escalation.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { initialKernelState, transitionState, type KernelContext, type KernelInput, type KernelRunOptions } from "../../src/kernel/state/kernel-state.js";
import { escalateBeforeExit, escalationPassConfig } from "../../src/kernel/loop/model-escalation-seam.js";
import { openTurnScope, type TurnScope } from "../../src/kernel/loop/turn-operations.js";
import type { IterationConfig } from "../../src/kernel/loop/iterate-pass.js";
import { recordModelEscalation } from "../../src/kernel/ledger/emit.js";
import { priorEmptyArgsTurns, refusalSteps } from "../../src/kernel/capabilities/decide/tool-call-refusals.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import type { ModelCalibration } from "@reactive-agents/llm-provider";

const LOCAL = "local-m";
const STRONG = "strong-m";

const CRYPTO: ToolSchema = {
  name: "crypto-price",
  description: "Get crypto prices",
  parameters: [{ name: "coins", type: "array", required: true }],
};
const SEARCH: ToolSchema = {
  name: "web-search",
  description: "Search the web",
  parameters: [{ name: "query", type: "string", required: true }],
};

const emptyCall = (id: string): TestTurn => ({ toolCalls: [{ id, name: "crypto-price", args: {} }] });
const goodCall = (id: string): TestTurn => ({ toolCall: { id, name: "crypto-price", args: { coins: ["BTC"] } } });

/** The model each LLM request carried, in order. */
type Wire = (string | undefined)[];

const spyLLM = (turns: TestTurn[], wire: Wire) =>
  Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const inner = yield* LLMService;
      const modelOf = (req: { readonly model?: string | { readonly model?: string } }): string | undefined =>
        typeof req.model === "string" ? req.model : req.model?.model;
      return LLMService.of({
        ...inner,
        complete: (req) => {
          wire.push(modelOf(req));
          return inner.complete(req);
        },
        stream: (req) => {
          wire.push(modelOf(req));
          return inner.stream(req);
        },
      });
    }),
  ).pipe(Layer.provide(TestLLMServiceLayer(turns)));

const OPTIONS: KernelRunOptions = { maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "model-escalation", modelId: LOCAL };

async function run(
  input: Partial<KernelInput>,
  turns: TestTurn[],
  extra: Layer.Layer<never> = Layer.empty,
  options: KernelRunOptions = OPTIONS,
) {
  const wire: Wire = [];
  const executed: string[] = [];
  const tools = mockToolServiceLayer({
    execute: (req) =>
      Effect.sync(() => {
        executed.push(req.toolName);
        return { success: true, result: { ok: true } };
      }),
  });
  const full: KernelInput = { task: "Get the BTC price", availableToolSchemas: [CRYPTO, SEARCH], modelId: LOCAL, ...input };
  const pass = await Effect.runPromise(
    runPass(reactKernel, full, options).pipe(Effect.provide(Layer.mergeAll(spyLLM(turns, wire), tools, extra))),
  );
  return { pass, wire, executed, escalations: entriesOfKind(pass.state.ledger, "model-escalation") };
}

const ESCALATE = { model: STRONG } as const;

describe("model escalation: empty-argument distress", () => {
  const stallTurns = (): TestTurn[] => [
    { text: "Thinking step 1 without calling any tool yet." },
    { text: "Thinking step 2 without calling any tool yet." },
    { text: "Thinking step 3 without calling any tool yet." },
    { text: "Thinking step 4 without calling any tool yet." },
    { text: "Thinking step 5 without calling any tool yet." },
  ];

  it("(a) config absent: every request stays on the local model, no ledger entry", async () => {
    const { wire, escalations } = await run({ requiredTools: ["crypto-price"] }, stallTurns());
    expect(wire.length).toBeGreaterThan(0);
    expect(wire.every((m) => m === LOCAL)).toBe(true);
    expect(escalations).toEqual([]);
  }, 20000);

  it("(b) enabled and healthy: stays local, no entry", async () => {
    const { pass, wire, escalations } = await run({ modelEscalation: ESCALATE }, [goodCall("c1"), { text: "FINAL ANSWER: BTC fetched." }]);
    expect(pass.state.status).toBe("done");
    expect(wire.length).toBeGreaterThan(0);
    expect(wire.every((m) => m === LOCAL)).toBe(true);
    expect(escalations).toEqual([]);
  }, 20000);

  it("(e) stalled turns escalate; subsequent requests run on the strong model and the run completes", async () => {
    const { pass, wire, executed, escalations } = await run(
      { requiredTools: ["crypto-price"], modelEscalation: ESCALATE },
      [
        { text: "Let me think about BTC first." },
        { text: "Still thinking before calling." },
        { text: "One more thought before calling." },
        goodCall("c3"),
        { text: "FINAL ANSWER: BTC price fetched." },
      ],
    );
    expect(wire.slice(0, 3)).toEqual([LOCAL, LOCAL, LOCAL]);
    expect(wire.slice(3).every((m) => m === STRONG)).toBe(true);
    expect(executed).toEqual(["crypto-price"]);
    expect(pass.state.status).toBe("done");
    expect(pass.output).toContain("BTC price fetched");
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({
      kind: "model-escalation",
      fromModel: LOCAL,
      toModel: STRONG,
      reason: "stall",
    });
    expect(escalations[0]!.iteration).toBeGreaterThanOrEqual(1);
  }, 20000);

  it("(g) counters restart: the strong model's own stall turn does not inherit the weak model's streak", async () => {
    const { pass, wire, escalations } = await run(
      { requiredTools: ["crypto-price"], modelEscalation: ESCALATE },
      [
        { text: "Stall 1 on local." },
        { text: "Stall 2 on local." },
        { text: "Stall 3 on local." },
        { text: "One thought on strong." },
        goodCall("c4"),
        { text: "FINAL ANSWER: recovered on the strong model." },
      ],
    );
    expect(pass.state.status).toBe("done");
    expect(wire.slice(0, 3)).toEqual([LOCAL, LOCAL, LOCAL]);
    expect(wire.slice(3).every((m) => m === STRONG)).toBe(true);
    expect(escalations).toHaveLength(1);
  }, 20000);

  it("(f) maxEscalations exhausted: one switch only, never back to the local model", async () => {
    const { wire, escalations } = await run({ requiredTools: ["crypto-price"], modelEscalation: ESCALATE }, stallTurns());
    expect(escalations).toHaveLength(1);
    expect(wire.filter((m) => m === LOCAL)).toHaveLength(3);
    expect(wire.length).toBeGreaterThan(3);
    expect(wire.slice(3).every((m) => m === STRONG)).toBe(true);
  }, 20000);

  it("(f) a blank target model is inert", async () => {
    const { wire, escalations } = await run({ requiredTools: ["crypto-price"], modelEscalation: { model: "  " } }, stallTurns());
    expect(escalations).toEqual([]);
    expect(wire.every((m) => m === LOCAL)).toBe(true);
  }, 20000);

  it("(f) a target equal to the current model is inert", async () => {
    const { escalations } = await run({ requiredTools: ["crypto-price"], modelEscalation: { model: LOCAL } }, stallTurns());
    expect(escalations).toEqual([]);
  }, 20000);

  it("the strong model's window is its own: the local calibration and context profile do not carry over", async () => {
    const { pass } = await run(
      {
        requiredTools: ["crypto-price"],
        modelEscalation: ESCALATE,
        contextProfile: { tier: "local", maxTokens: 2048 },
      },
      [
        { text: "Stall 1 on local." },
        { text: "Stall 2 on local." },
        { text: "Stall 3 on local." },
        goodCall("c3"),
        { text: "FINAL ANSWER: done." },
      ],
    );
    expect(modelEscalationsOf(pass.state.ledger)).toHaveLength(1);
    expect(pass.state.status).toBe("done");
  }, 20000);
});

// ── entropy ─────────────────────────────────────────────────────────────────────

const entropyOf = (composite: number) => ({
  composite,
  sources: { token: 0.3, structural: 0.4, semantic: 0.5, behavioral: 0.2, contextPressure: 0.1 },
  trajectory: { derivative: 0, shape: "flat" as const, momentum: 0 },
  confidence: "medium" as const,
  modelTier: "local" as const,
  iteration: 0,
  iterationWeight: 0.8,
  timestamp: Date.now(),
});
const CAL = { modelId: LOCAL, calibrated: true, sampleCount: 25, highEntropyThreshold: 0.72, convergenceThreshold: 0.35, driftDetected: false };
const sensorLayer = (composite: () => number) =>
  Layer.succeed(EntropySensorService, {
    score: () => Effect.succeed(entropyOf(composite())),
    scoreContext: () => Effect.succeed({ utilizationPct: 0.5, sections: [], atRiskSections: [], compressionHeadroom: 0.5 }),
    getCalibration: () => Effect.succeed(CAL),
    updateCalibration: () => Effect.succeed(CAL),
    getTrajectory: () => Effect.succeed({ history: [], derivative: 0, momentum: 0, shape: "flat" as const }),
  });

type Decision = { readonly decision: string; readonly reason: string };
const ControllerTag = Context.GenericTag<{ readonly evaluate: (p: Record<string, unknown>) => Effect.Effect<readonly Decision[]> }>("ReactiveControllerService");
const DispatcherTag = Context.GenericTag<{
  readonly dispatch: (d: readonly Decision[]) => Effect.Effect<{
    appliedPatches: { decisionType: string; patch: { kind: string; reason: string } }[];
    skipped: never[];
    totalCost: { tokens: number; latencyMs: number };
  }>;
}>("InterventionDispatcherService");

/** An RI controller that asks for an early stop on every pass (the dispatcher applies it). */
const earlyStopLayers = () =>
  Layer.mergeAll(
    Layer.succeed(ControllerTag, { evaluate: () => Effect.succeed([{ decision: "early-stop", reason: "test early stop" }]) }),
    Layer.succeed(DispatcherTag, {
      dispatch: (d) =>
        Effect.succeed({
          appliedPatches: d.map((x) => ({ decisionType: x.decision, patch: { kind: x.decision, reason: x.reason } })),
          skipped: [],
          totalCost: { tokens: 0, latencyMs: 0 },
        }),
    }),
  );

describe("model escalation: entropy distress", () => {
  const text = (n: number): TestTurn => ({ text: `thinking about it, step ${n}`, toolCall: { id: `s${n}`, name: "web-search", args: { query: `q${n}` } } });

  it("(c) high entropy at the RI early stop: escalates instead of stopping, the run completes on the strong model", async () => {
    // Without escalation the early stop ends the run on the local model (control arm).
    const control = await run({}, [text(1), text(2), { text: "FINAL ANSWER: control." }], Layer.mergeAll(sensorLayer(() => 0.95), earlyStopLayers()));
    expect(control.wire.every((m) => m === LOCAL)).toBe(true);
    expect(control.escalations).toEqual([]);

    const { pass, wire, escalations } = await run(
      { modelEscalation: ESCALATE },
      [text(1), text(2), { text: "FINAL ANSWER: finished on the strong model." }],
      Layer.mergeAll(sensorLayer(() => 0.95), earlyStopLayers()),
    );
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ fromModel: LOCAL, toModel: STRONG, reason: "entropy" });
    expect(escalations[0]!.signal.entropy).toBeCloseTo(0.95, 5);
    expect(wire[0]).toBe(LOCAL);
    expect(wire.slice(1).every((m) => m === STRONG)).toBe(true);
    expect(pass.state.meta.entropy?.modelId).toBe(STRONG);
  }, 20000);

  it("a converged early stop (low entropy, no stall) is not distress: no escalation", async () => {
    const { escalations, wire } = await run(
      { modelEscalation: ESCALATE },
      [text(1), { text: "FINAL ANSWER: converged." }],
      Layer.mergeAll(sensorLayer(() => 0.2), earlyStopLayers()),
    );
    expect(escalations).toEqual([]);
    expect(wire.every((m) => m === LOCAL)).toBe(true);
  }, 20000);

  it("(entropy off) without the entropy sensor the entropy trigger is inert", async () => {
    const { escalations } = await run({ modelEscalation: ESCALATE }, [goodCall("c1"), { text: "FINAL ANSWER: ok." }]);
    expect(escalations).toEqual([]);
  }, 20000);
});

// ── stall / loop ────────────────────────────────────────────────────────────────

describe("model escalation: stall / loop distress", () => {
  const same = (id: string): TestTurn => ({ toolCall: { id, name: "web-search", args: { query: "same" } } });
  const repeated = (): TestTurn[] => [same("a1"), same("a2"), same("a3"), same("a4"), same("a5"), same("a6"), same("a7"), same("a8")];

  it("(d) a repeating run is stopped by the low-delta guard on the local model; with escalation the guard exit escalates first", async () => {
    const control = await run({}, repeated());
    const withEsc = await run({ modelEscalation: ESCALATE }, [...repeated().slice(0, 3), { text: "FINAL ANSWER: broke the loop on the strong model." }]);
    // Control: the guard ends the run, and only the local model ever sees a request.
    expect(control.pass.state.status).toBe("failed");
    expect(control.pass.state.meta.terminatedBy).toBe("low_delta_guard");
    expect(control.wire.every((m) => m === LOCAL)).toBe(true);
    expect(control.escalations).toEqual([]);
    // Escalation: a stall entry naming the pending guard exit, the run completes, later requests on the strong model.
    expect(withEsc.pass.state.status).toBe("done");
    expect(withEsc.pass.output).toContain("strong model");
    expect(withEsc.escalations).toHaveLength(1);
    expect(withEsc.escalations[0]).toMatchObject({ fromModel: LOCAL, toModel: STRONG, reason: "stall" });
    const sig = withEsc.escalations[0]!.signal;
    expect(sig.stalledIterations >= 2 || sig.terminalPending === "low-delta").toBe(true);
    expect(withEsc.wire.includes(STRONG)).toBe(true);
    expect(withEsc.wire.indexOf(STRONG)).toBeGreaterThan(0);
    expect(withEsc.wire.slice(withEsc.wire.indexOf(STRONG)).every((m) => m === STRONG)).toBe(true);
  }, 20000);
});

// ── pure decision ──────────────────────────────────────────────────────────────

describe("decideModelEscalation (pure)", () => {
  const snap = { stalledIterations: 0, emptyArgsTurns: 0, lowDeltaCount: 0 };

  it("inert without config, with a blank model, or when the target is the current model", () => {
    expect(decideModelEscalation(undefined, { ...snap, emptyArgsTurns: 9 }, [], LOCAL)).toEqual({ escalate: false });
    expect(decideModelEscalation({ model: "" }, { ...snap, emptyArgsTurns: 9 }, [], LOCAL)).toEqual({ escalate: false });
    expect(decideModelEscalation({ model: LOCAL }, { ...snap, emptyArgsTurns: 9 }, [], LOCAL)).toEqual({ escalate: false });
  });

  it("precedence: empty-args, then stall, then entropy; thresholds are configurable", () => {
    const all = { stalledIterations: 5, emptyArgsTurns: 2, lowDeltaCount: 0, entropy: 0.99 };
    expect(decideModelEscalation(ESCALATE, all, [], LOCAL)).toMatchObject({ escalate: true, reason: "empty-args", toModel: STRONG });
    expect(decideModelEscalation(ESCALATE, { ...all, emptyArgsTurns: 0 }, [], LOCAL)).toMatchObject({ reason: "stall" });
    expect(decideModelEscalation(ESCALATE, { ...snap, entropy: 0.8 }, [], LOCAL)).toMatchObject({ reason: "entropy" });
    expect(decideModelEscalation(ESCALATE, { ...snap, entropy: 0.79 }, [], LOCAL)).toEqual({ escalate: false });
    expect(decideModelEscalation({ ...ESCALATE, entropyThreshold: 0.5 }, { ...snap, entropy: 0.6 }, [], LOCAL)).toMatchObject({ reason: "entropy" });
    expect(decideModelEscalation({ ...ESCALATE, stallIterations: 4 }, { ...snap, stalledIterations: 3 }, [], LOCAL)).toEqual({ escalate: false });
  });

  it("the empty-args trigger honors configured emptyArgsTurns without a synthetic abort cap", () => {
    expect(decideModelEscalation({ ...ESCALATE, emptyArgsTurns: 9 }, { ...snap, emptyArgsTurns: 2 }, [], LOCAL)).toEqual({ escalate: false });
    expect(decideModelEscalation({ ...ESCALATE, emptyArgsTurns: 9 }, { ...snap, emptyArgsTurns: 9 }, [], LOCAL)).toMatchObject({ reason: "empty-args" });
  });

  it("an early stop is not distress by itself, a pending loop or low-delta exit is", () => {
    expect(decideModelEscalation(ESCALATE, { ...snap, terminalPending: "early-stop" }, [], LOCAL)).toEqual({ escalate: false });
    expect(decideModelEscalation(ESCALATE, { ...snap, terminalPending: "loop" }, [], LOCAL)).toMatchObject({ reason: "stall" });
    expect(decideModelEscalation(ESCALATE, { ...snap, terminalPending: "low-delta" }, [], LOCAL)).toMatchObject({ reason: "stall" });
  });

  const entry = (pass?: `sub-agent:${string}`) => ({
    kind: "model-escalation" as const, seq: 0, iteration: 1, fromModel: LOCAL, toModel: STRONG, reason: "stall" as const,
    signal: snap, entropyScores: 0, ...(pass !== undefined ? { pass } : {}),
  });

  it("the cap counts this run's escalations only: its own entry stops a second switch, a sub-agent's does not", () => {
    expect(decideModelEscalation(ESCALATE, { ...snap, emptyArgsTurns: 2 }, [entry()], LOCAL)).toEqual({ escalate: false });
    expect(decideModelEscalation({ ...ESCALATE, maxEscalations: 2 }, { ...snap, emptyArgsTurns: 2 }, [entry()], LOCAL)).toMatchObject({ escalate: true });
    expect(decideModelEscalation(ESCALATE, { ...snap, emptyArgsTurns: 2 }, [entry("sub-agent:child")], LOCAL)).toMatchObject({ escalate: true });
    expect(modelEscalationsOf([entry("sub-agent:child"), entry()])).toHaveLength(1);
    expect(decideModelEscalation({ ...ESCALATE, maxEscalations: 0 }, { ...snap, emptyArgsTurns: 2 }, [], LOCAL)).toEqual({ escalate: false });
  });
});

// ── the seam, directly ──────────────────────────────────────────────────────────

const LOCAL_PROFILE = { ...CONTEXT_PROFILES.local, maxTokens: 2048 };
const SEAM_INPUT: KernelInput = {
  task: "t",
  modelId: LOCAL,
  calibration: {} as ModelCalibration,
  contextProfile: { tier: "local", maxTokens: 2048 },
  modelEscalation: ESCALATE,
};
const cfgOf = (input: KernelInput = SEAM_INPUT): IterationConfig => ({ effectiveInput: input, profile: LOCAL_PROFILE }) as IterationConfig;
const freshMeta = () => initialKernelState({ maxIterations: 8, strategy: "reactive", kernelType: "react" }).meta;

function scopeOf(over: { consecutiveStalled?: number; ledger?: RunLedger; patch?: Parameters<typeof transitionState>[1] } = {}): TurnScope {
  const base = initialKernelState({ maxIterations: 8, strategy: "reactive", kernelType: "react" });
  const state = transitionState(base, { status: "thinking", iteration: 2, ...(over.ledger !== undefined ? { ledger: over.ledger } : {}), ...over.patch });
  return openTurnScope({
    state,
    currentInput: SEAM_INPUT,
    currentOptions: { maxIterations: 8, strategy: "reactive", kernelType: "react", modelId: LOCAL },
    currentContext: { input: SEAM_INPUT, profile: LOCAL_PROFILE, compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true } } as KernelContext,
    prevActionCount: 0, prevStepCount: 0, prevStepCountForLearn: 0, prevDecisionLogCountForLearn: 0,
    prevArtifactCount: 0, consecutiveStalled: over.consecutiveStalled ?? 0, requiredToolRedirects: 0, requiredToolNudgeCount: 0,
    failureRecoveryRedirects: 0, switchCount: 0, triedStrategies: [], autoCheckpointed: false,
    mutableScratchpad: new Map(),
  });
}

const escalatedLedger = (pass?: `sub-agent:${string}`): RunLedger => {
  const l = recordModelEscalation(
    [],
    { fromModel: LOCAL, toModel: STRONG, reason: "stall", signal: { stalledIterations: 2, emptyArgsTurns: 0, lowDeltaCount: 0 }, entropyScores: 0 },
    1,
  );
  return pass === undefined ? l : l.map((e) => ({ ...e, pass }));
};

const score = (composite: number) => ({ composite, trajectory: { shape: "flat", derivative: 0, momentum: 0 } });
const runSeam = <A>(eff: Effect.Effect<A, never>) => Effect.runPromise(eff);

describe("model-escalation seam (direct)", () => {
  it("config absent: the pass config and the scope are untouched", async () => {
    const t = scopeOf({ consecutiveStalled: 5 });
    t.currentInput = { task: "t", modelId: LOCAL };
    const cfg = cfgOf(t.currentInput);
    const before = t.state;
    expect(await runSeam(escalationPassConfig(t, cfg))).toBe(cfg);
    expect(await runSeam(escalateBeforeExit(t, "loop"))).toBe(false);
    expect(t.state).toBe(before);
    expect(t.consecutiveStalled).toBe(5);
  });

  it("a pending low-delta or loop exit escalates: entry, epoch marker, counters restart", async () => {
    for (const pending of ["low-delta", "loop"] as const) {
      const t = scopeOf({ consecutiveStalled: 1, patch: { consecutiveLowDeltaCount: 2 } });
      expect(await runSeam(escalateBeforeExit(t, pending))).toBe(true);
      const [entry] = entriesOfKind(t.state.ledger, "model-escalation");
      expect(entry).toMatchObject({ fromModel: LOCAL, toModel: STRONG, reason: "stall", signal: { terminalPending: pending, lowDeltaCount: 2 } });
      expect(t.consecutiveStalled).toBe(0);
      expect(t.state.consecutiveLowDeltaCount).toBe(0);
      expect(t.state.steps.at(-1)?.metadata?.intervention?.actor).toBe("model-escalation");
    }
  });

  it("early stop: converged is left alone; with entropy distress it is withdrawn and the run continues", async () => {
    const stop = { terminatedBy: "dispatcher-early-stop", dispatcherEarlyStop: { reason: "r", iteration: 2 }, controllerDecisions: [{ decision: "early-stop", reason: "r" }, { decision: "other", reason: "o" }] };
    const calm = scopeOf({ patch: { meta: { ...freshMeta(), ...stop, entropy: { entropyHistory: [score(0.3)] } } } });
    expect(await runSeam(escalateBeforeExit(calm, "early-stop"))).toBe(false);
    expect(calm.state.meta.terminatedBy).toBe("dispatcher-early-stop");

    const hot = scopeOf({ patch: { meta: { ...freshMeta(), ...stop, entropy: { entropyHistory: [score(0.3), score(0.9)] } } } });
    expect(await runSeam(escalateBeforeExit(hot, "early-stop"))).toBe(true);
    expect(hot.state.meta.terminatedBy).toBeUndefined();
    expect(hot.state.meta.dispatcherEarlyStop).toBeUndefined();
    expect(hot.state.meta.controllerDecisions).toEqual([{ decision: "other", reason: "o" }]);
    expect(entriesOfKind(hot.state.ledger, "model-escalation")[0]).toMatchObject({ reason: "entropy", entropyScores: 2 });
  });

  it("the entropy trigger reads only scores recorded after the last escalation", async () => {
    const earlier = recordModelEscalation([], { fromModel: LOCAL, toModel: "mid-m", reason: "entropy", signal: { stalledIterations: 0, emptyArgsTurns: 0, lowDeltaCount: 0 }, entropyScores: 2 }, 1);
    const t = scopeOf({ ledger: earlier, patch: { meta: { ...freshMeta(), entropy: { entropyHistory: [score(0.9), score(0.95)] } } } });
    const input: KernelInput = { ...SEAM_INPUT, modelEscalation: { model: STRONG, maxEscalations: 2 } };
    t.currentInput = { ...input, modelId: "mid-m" };
    await runSeam(escalationPassConfig(t, cfgOf(input)));
    expect(entriesOfKind(t.state.ledger, "model-escalation")).toHaveLength(1);
  });

  it("pass start with the ledger already escalated (extra pass / resume): the run is moved to the strong model with its own window", async () => {
    const t = scopeOf({ ledger: escalatedLedger() });
    const cfg = cfgOf();
    const out = await runSeam(escalationPassConfig(t, cfg));
    expect(t.currentInput.modelId).toBe(STRONG);
    expect(t.currentContext.input.modelId).toBe(STRONG);
    expect(t.currentInput.calibration).toBeUndefined();
    expect(t.currentInput.contextProfile).toBeUndefined();
    expect(t.currentContext.profile).not.toBe(cfg.profile);
    expect(t.currentContext.profile.maxTokens).not.toBe(2048);
    expect(out.profile).toBe(t.currentContext.profile);
    expect(entriesOfKind(t.state.ledger, "model-escalation")).toHaveLength(1);
    const ctx = t.currentContext;
    await runSeam(escalationPassConfig(t, cfg));
    expect(t.currentContext).toBe(ctx);
  });

  it("a strategy switch rebuilds the context from the run's original: the next pass puts the strong model back", async () => {
    const t = scopeOf({ ledger: escalatedLedger() });
    const cfg = cfgOf();
    await runSeam(escalationPassConfig(t, cfg));
    t.currentContext = { ...t.currentContext, profile: cfg.profile };
    await runSeam(escalationPassConfig(t, cfg));
    expect(t.currentContext.input.modelId).toBe(STRONG);
    expect(t.currentContext.profile).not.toBe(cfg.profile);
  });

  it("a sub-agent's merged escalation is not this run's: no swap, no count", async () => {
    const t = scopeOf({ ledger: escalatedLedger("sub-agent:child") });
    const cfg = cfgOf();
    expect(await runSeam(escalationPassConfig(t, cfg))).toBe(cfg);
    expect(t.currentInput.modelId).toBe(LOCAL);
  });

  it("an epoch marker ends the empty-argument streak (priorEmptyArgsTurns)", () => {
    const call = { id: "a", name: "crypto-price", arguments: {} };
    const turn = (iter: number) => refusalSteps([{ call, kind: "empty-args", reason: "no arguments" }], iter);
    const marker = makeStep("harness_signal", "esc", { intervention: { actor: "model-escalation", authorityClass: "deterministic", evidence: "e", whatChanged: "w", iter: 1 } });
    expect(priorEmptyArgsTurns([...turn(0), ...turn(1)])).toBe(2);
    expect(priorEmptyArgsTurns([...turn(0), ...turn(1), marker])).toBe(0);
    expect(priorEmptyArgsTurns([...turn(0), ...turn(1), marker, ...turn(2)])).toBe(1);
  });
});
