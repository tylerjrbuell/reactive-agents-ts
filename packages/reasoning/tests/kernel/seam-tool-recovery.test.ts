// Run: bun test packages/reasoning/tests/kernel/seam-tool-recovery.test.ts --timeout 20000
//
// One recovery instruction after a tool failure (2026-12-02).
//
// Evidence: wiki/Research/Harness-Reports/2026-12-02-guard-fork-ablation.md
// (finding 1) and 2026-12-02-mechanism-audit.md (cleanup 2). The reactive
// controller's tool-failure redirect ("Stop retrying that call") and the
// kernel's recovery steer ("Retry X with corrected arguments ... Do not
// finalize yet") wrote the same guidance kind. The steer replaced the redirect
// in 14 of 17 forked activations; when both survived they contradicted.
//
// Pins (kernel/state/tool-recovery.ts is the one rule; both writers feed it):
//   (1) the rule: fixable -> retry; never ran / repeated / unavailable /
//       untried route -> switch;
//   (2) a fixable failure gives ONE retry instruction;
//   (3) a not-executed or repeated failure gives ONE switch instruction, never both;
//   (4) the RI redirect and the kernel steer never both land in one turn's
//       guidance: the controller's facts and the steer's fold into one line;
//   (5) an `errorRecovery` writer can no longer replace the recovery line;
//   (6) end to end: the decision reaches the request once, and the turn emits
//       one `harness-signal-injected` with origin `tool-recovery:<branch>`;
//   (7) loop guidance on a tool feeds a switch fact (its loop note rides the
//       one line); a controller retry plus a loop in one turn is one switch
//       line; a loop not on one tool writes only the non-recovery `loopWarning`;
//   (8) a grounding redirect explained by failed tools folds into the turn's
//       decision: one recovery line, never a second one on `errorRecovery`.
//
// RED-ON-CUT (shown during the mission 2026-12-02, then restored):
//   - drop rule 1 (`notExecuted -> switch`) in decideToolRecovery: (1) and (3)
//     not-executed fail;
//   - drop the `repeats >= REPEATED_FAILURE_SWITCH` arm: (1) and (3) repeated fail;
//   - make resolveToolRecovery ignore the prior decision (no merge): (4) fails
//     (sources lose `controller`; the steer alone retries);
//   - drop the `emitToolRecoveryRendered` call in think.ts: (6) fails;
//   - drop `|| f.loop !== undefined` from rule 1, or never take loop
//     guidance's tool path: (7) fails (retry, or no loop-guidance source);
//   - write the grounding redirect's text to `errorRecovery` again in
//     arbitrator.ts: (8) fails (two recovery lines).
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option, Ref } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EntropySensorService, EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { toTraceEvent, type TraceEvent } from "@reactive-agents/trace";
import { decideToolRecovery, type ToolRecoveryFacts } from "../../src/kernel/state/tool-recovery.js";
import { contributeGuidance, renderGuidance, type PendingGuidance } from "../../src/kernel/state/guidance-channel.js";
import { runReactiveObserver } from "../../src/kernel/capabilities/reflect/reactive-observer.js";
import { runStallDeliverableStep } from "../../src/kernel/loop/runner-helpers/stall-deliverable.js";
import { defaultVerifier } from "../../src/kernel/capabilities/verify/verifier.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelRunOptions, makeKernelState, makeStrategyServices } from "../../src/testing/kernel-fixtures.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import type { KernelInput, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";
import type { StrategyServices } from "../../src/kernel/utils/service-utils.js";
import { evidenceOf } from "./tool-evidence-fixture.js";
import { detectLoopPattern } from "../../src/kernel/capabilities/reflect/loop-detector.js";
import { applyLoopGuidance } from "../../src/kernel/loop/runner-helpers/loop-resolution.js";
import { arbitrateAndApply, arbitrationContextFromState } from "../../src/kernel/capabilities/decide/arbitrator.js";

const failedObs = (tool: string, error: string, notExecuted = false): ReasoningStep =>
  makeStep("observation", error, { observationResult: makeObservationResult(tool, false, error, { notExecuted }) });

const facts = (f: Partial<ToolRecoveryFacts>): ToolRecoveryFacts => ({ tool: "t", failedTools: ["t"], repeats: 1, ...f });

/** The `Guidance:` lines a turn would send for this record. */
const lines = (g: PendingGuidance | undefined) => renderGuidance(g).lines.map((l) => l.line);
const recoveryLines = (g: PendingGuidance | undefined) => lines(g).filter((l) => l.startsWith("Recovery required"));

const RETRY = /Retry \S+ with corrected arguments/;
const SWITCH = /Do not repeat that call|repeating the call will not help|Try an alternate path|Use \S+ instead/;

describe("(1) the rule", () => {
  it("fixable failures retry; failures that cannot succeed switch", () => {
    expect(decideToolRecovery(facts({}))).toBe("retry");
    expect(decideToolRecovery(facts({ argumentRejected: true }))).toBe("retry");
    expect(decideToolRecovery(facts({ argumentRejected: true, repeats: 3 }))).toBe("retry");
    expect(decideToolRecovery(facts({ policy: { excerpt: "outside the working root" } }))).toBe("retry");
    expect(decideToolRecovery(facts({ notExecuted: true }))).toBe("switch");
    expect(decideToolRecovery(facts({ notExecuted: true, argumentRejected: true, repeats: 1 }))).toBe("retry");
    expect(decideToolRecovery(facts({ notExecuted: true, argumentRejected: true, repeats: 2 }))).toBe("switch");
    expect(decideToolRecovery(facts({ notExecuted: true, argumentRejected: true, repeats: 1, loop: { note: "Loop detected" } }))).toBe("switch");
    expect(decideToolRecovery(facts({ repeats: 2 }))).toBe("switch");
    expect(decideToolRecovery(facts({ route: "http-get" }))).toBe("switch");
    expect(decideToolRecovery(facts({ unavailable: { streak: 4 } }))).toBe("switch");
  });
});

// ── The kernel steer, through the real stall writer ──────────────────────────
const options = makeKernelRunOptions({ strategy: "reactive" });
const stateOf = (steps: readonly ReasoningStep[], pendingGuidance?: PendingGuidance): KernelState =>
  makeKernelState({ steps, evidence: evidenceOf(steps), iteration: 3, ...(pendingGuidance ? { pendingGuidance } : {}) });
const stall = (state: KernelState) =>
  Effect.runPromise(
    runStallDeliverableStep({
      state,
      currentInput: makeKernelInput({ availableToolSchemas: [] }),
      currentOptions: options,
      missingRequiredByCount: [],
      stallTriggered: true,
      totalArtifacts: 0,
      consecutiveStalled: 3,
      requiredToolNudgeCount: 0,
      failureRecoveryRedirects: 0,
      maxRequiredToolNudges: 3,
      maxFailureRecoveryRedirects: 2,
      verifier: defaultVerifier,
      emitLog: () => Effect.void,
    }),
  );

describe("(2) a fixable failure gives one retry instruction", () => {
  it("rejected arguments, first failure", async () => {
    const r = await stall(stateOf([failedObs("file-write", "Input validation failed: missing required parameter \"path\"")]));
    expect(r.outcome).toBe("next");
    expect(r.state.pendingGuidance?.toolRecovery?.branch).toBe("retry");
    const sent = recoveryLines(r.state.pendingGuidance);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(RETRY);
    expect(sent[0]).not.toMatch(SWITCH);
  });

  it("first missing-parameter validation failure with notExecuted=true retries instead of switching", async () => {
    const r = await stall(stateOf([failedObs("shell-execute", 'Missing required parameter "command"', true)]));
    expect(r.outcome).toBe("next");
    expect(r.state.pendingGuidance?.toolRecovery?.branch).toBe("retry");
    const sent = recoveryLines(r.state.pendingGuidance);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(RETRY);
    expect(sent[0]).not.toMatch(SWITCH);
    expect(sent[0]).not.toContain("did not run");
  });
});

describe("(3) a not-executed or repeated failure gives one switch instruction, never both", () => {
  it("the call never ran", async () => {
    const r = await stall(stateOf([failedObs("code-execute", "Nothing was executed: bash is not a supported language", true)]));
    expect(r.state.pendingGuidance?.toolRecovery?.branch).toBe("switch");
    const sent = recoveryLines(r.state.pendingGuidance);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("code-execute did not run");
    expect(sent[0]).not.toMatch(RETRY);
  });

  it("the same failure repeated", async () => {
    const err = "Error: connection refused";
    const r = await stall(stateOf([failedObs("flaky-tool", err), failedObs("flaky-tool", err)]));
    expect(r.state.pendingGuidance?.toolRecovery?.branch).toBe("switch");
    const sent = recoveryLines(r.state.pendingGuidance);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("flaky-tool failed 2 times in a row");
    expect(sent[0]).not.toMatch(RETRY);
  });
});

// ── The RI redirect, through the real observer ───────────────────────────────
const entropyScore = {
  composite: 0.5,
  sources: { token: 0, structural: 0.5, semantic: 0, behavioral: 0, contextPressure: 0 },
  trajectory: { derivative: 0, shape: "flat" as const, momentum: 0 },
  confidence: "medium" as const,
  modelTier: "local" as const,
  iteration: 0,
  iterationWeight: 1,
  timestamp: 0,
};
const calibration = { modelId: "test", calibrated: false, sampleCount: 0, highEntropyThreshold: 0.8, convergenceThreshold: 0.4, driftDetected: false };
const entropySensor: EntropySensorService["Type"] = {
  score: () => Effect.succeed(entropyScore),
  scoreContext: () => Effect.succeed({ utilizationPct: 0, sections: [], atRiskSections: [], compressionHeadroom: 1 }),
  getCalibration: () => Effect.succeed(calibration),
  updateCalibration: () => Effect.succeed(calibration),
  getTrajectory: () => Effect.succeed({ history: [], derivative: 0, momentum: 0, shape: "flat" as const }),
};
type DispatchFn = NonNullable<Option.Option.Value<StrategyServices["dispatcher"]>>["dispatch"];

/** A controller that fires the redirect and a dispatcher that applies its `tool-recovery` patch. */
const redirectServices = (tool: string, streak: number) => redirectServicesWith({ tool, streak });
const redirectServicesWith = (redirect: { tool: string; streak: number; argumentsRejected?: true }) => {
  const tool = redirect.tool;
  const dispatch: DispatchFn = (decisions) =>
    Effect.succeed({
      appliedPatches: decisions.map((d) => ({ decisionType: d.decision, patch: { kind: "tool-recovery", ...redirect } })),
      skipped: [],
      totalCost: { tokens: 0, latencyMs: 0 },
    });
  return makeStrategyServices({
    entropySensor: Option.some(entropySensor),
    reactiveController: Option.some({ evaluate: () => Effect.succeed([{ decision: "tool-failure-redirect", reason: `"${tool}" failed` }]) }),
    dispatcher: Option.some({ dispatch }),
  });
};
const observe = (state: KernelState, services: StrategyServices) =>
  Effect.runPromise(
    runReactiveObserver(
      { ...state, meta: { ...state.meta, entropy: { modelId: "test", entropyHistory: [entropyScore] } } },
      services,
      Option.none(),
      0,
      options,
    ),
  ).then((r) => r.state);

describe("(4) the RI redirect and the kernel steer never both land in one turn", () => {
  it("the redirect alone writes the one decision (no text of its own)", async () => {
    const err = "Error: connection refused";
    const s = await observe(stateOf([makeStep("thought", "retry"), failedObs("flaky-tool", err), failedObs("flaky-tool", err)]), redirectServices("flaky-tool", 2));
    expect(s.pendingGuidance?.toolRecovery?.sources).toEqual(["controller"]);
    expect(s.pendingGuidance?.toolRecovery?.branch).toBe("switch");
    expect(s.pendingGuidance?.errorRecovery).toBeUndefined();
    expect(recoveryLines(s.pendingGuidance)).toHaveLength(1);
  });

  it("redirect then steer in one turn: one line from both writers' facts", async () => {
    // A first failure the kernel alone would retry; the controller saw a 2-batch streak.
    const steps = [makeStep("thought", "retry"), failedObs("file-read", "Error: connection refused")];
    const afterRi = await observe(stateOf(steps), redirectServices("file-read", 2));
    const r = await stall(afterRi);
    const decision = r.state.pendingGuidance?.toolRecovery;
    expect(decision?.sources).toEqual(["controller", "kernel-steer"]);
    // The controller's streak makes it a repeated failure: switch, one voice.
    expect(decision?.branch).toBe("switch");
    const sent = lines(r.state.pendingGuidance);
    expect(sent.filter((l) => l.startsWith("Recovery required"))).toHaveLength(1);
    expect(sent.join("\n")).not.toMatch(RETRY);
    expect(sent.join("\n")).not.toContain("Stop retrying");
  });

  it("CONTROL: the steer alone on the same first failure retries", async () => {
    const r = await stall(stateOf([failedObs("file-read", "Error: connection refused")]));
    expect(r.state.pendingGuidance?.toolRecovery?.sources).toEqual(["kernel-steer"]);
    expect(r.state.pendingGuidance?.toolRecovery?.branch).toBe("retry");
  });
});

describe("(5) an errorRecovery writer cannot replace the recovery line", () => {
  it("a later errorRecovery write keeps the decision", async () => {
    const r = await stall(stateOf([failedObs("file-read", "Error: connection refused")]));
    const later = contributeGuidance(r.state.pendingGuidance, [{ kind: "errorRecovery", text: "Required tool quota not met." }]);
    expect(recoveryLines(later)).toHaveLength(1);
    expect(lines(later)).toContain("Required tool quota not met.");
  });
});

// ── (7) Loop guidance feeds the same decision ────────────────────────────────
const action = (tool: string, args: Record<string, unknown>, id: string): ReasoningStep =>
  makeStep("action", JSON.stringify({ tool, input: JSON.stringify(args) }), { toolCall: { id, name: tool, arguments: args } });

describe("(7) a loop on a tool is a switch fact, never a line of its own", () => {
  const ARG_ERR = "Input validation failed: missing required parameter \"parent\"";
  const looped = (): ReasoningStep[] =>
    [1, 2, 3].flatMap((i) => [action("notion-create-pages", { title: "x" }, `c${i}`), failedObs("notion-create-pages", ARG_ERR)]);
  const loopOf = (steps: readonly ReasoningStep[]) => {
    const d = detectLoopPattern(steps, 3, 50, 50);
    expect(d?.tool).toBe("notion-create-pages");
    return d!;
  };
  const guide = (state: KernelState, steps: readonly ReasoningStep[]) =>
    Effect.runPromise(applyLoopGuidance({ state, detection: loopOf(steps), maxIterations: 10, longHorizon: false, taskId: "t" }));

  it("controller retry fact + loop detection in one turn: one line, and it says switch", async () => {
    const steps = [makeStep("thought", "retry"), ...looped()];
    // The controller saw rejected arguments: alone, that is a retry.
    const afterRi = await observe(stateOf(steps), redirectServicesWith({ tool: "notion-create-pages", streak: 2, argumentsRejected: true }));
    expect(afterRi.pendingGuidance?.toolRecovery?.branch).toBe("retry");
    const out = await guide(afterRi, steps);
    const decision = out?.pendingGuidance?.toolRecovery;
    expect(decision?.sources).toEqual(["controller", "loop-guidance"]);
    expect(decision?.branch).toBe("switch");
    const sent = lines(out?.pendingGuidance);
    expect(sent.filter((l) => /Recovery required/.test(l))).toHaveLength(1);
    expect(sent.join("\n")).not.toMatch(RETRY);
    // The loop note rides inside the one line; loop guidance writes no recovery text of its own.
    expect(decision?.text).toContain("Loop detected: notion-create-pages repeated without progress");
    expect(out?.pendingGuidance?.errorRecovery).toBeUndefined();
    expect(out?.pendingGuidance?.loopDetected).toBeUndefined();
  });

  it("a loop that is not on one tool keeps its words in the non-recovery slot", async () => {
    const thoughts = [1, 2, 3, 4].map((i) => makeStep("thought", `pondering ${i}`));
    const d = detectLoopPattern(thoughts, 3, 50, 3);
    expect(d?.tool).toBeUndefined();
    const out = await Effect.runPromise(applyLoopGuidance({ state: stateOf(thoughts), detection: d!, maxIterations: 10, longHorizon: false, taskId: "t" }));
    expect(out?.pendingGuidance?.loopWarning).toContain("loop warning 1 of");
    expect(out?.pendingGuidance?.toolRecovery).toBeUndefined();
    expect(out?.pendingGuidance?.errorRecovery).toBeUndefined();
  });
});

// ── (8) The grounding redirect joins the decision ────────────────────────────
describe("(8) grounding redirect + a recovery decision in one turn: one recovery line", () => {
  it("the redirect folds into the existing decision instead of adding a line", async () => {
    const steps = [makeStep("thought", "retry"), failedObs("file-read", "Error: connection refused")];
    const afterRi = await observe(stateOf(steps), redirectServicesWith({ tool: "file-read", streak: 1 }));
    expect(afterRi.pendingGuidance?.toolRecovery).toBeDefined();
    const ctx = arbitrationContextFromState(afterRi, { task: "Read the file and report.", requiredTools: ["file-read"] });
    const out = arbitrateAndApply(afterRi, { kind: "agent-final-answer", via: undefined, output: "The file says hello." }, ctx);
    expect(out.meta.groundingRedirectCount).toBe(1);
    const sent = lines(out.pendingGuidance);
    expect(sent.filter((l) => /Recovery required/.test(l))).toHaveLength(1);
    expect(out.pendingGuidance?.toolRecovery?.sources).toEqual(["controller", "kernel-steer"]);
  });

  it("CONTROL: with no failed tool the redirect keeps its grounding line", () => {
    const state = stateOf([makeStep("thought", "answering")]);
    const ctx = arbitrationContextFromState(state, { task: "Read the file and report.", requiredTools: ["file-read"] });
    const out = arbitrateAndApply(state, { kind: "agent-final-answer", via: undefined, output: "The file says hello." }, ctx);
    expect(out.meta.groundingRedirectCount).toBe(1);
    expect(out.pendingGuidance?.errorRecovery).toContain("Grounding required");
    expect(out.pendingGuidance?.toolRecovery).toBeUndefined();
  });
});

// ── End to end: the request and the branch signal ────────────────────────────
describe("(6) end to end: one line reaches the request, one branch signal per turn", () => {
  it("a repeated identical failure: the next request carries one switch line; the turn emits tool-recovery:switch", async () => {
    const SCHEMAS = [{ name: "probe", description: "probe a source", parameters: [{ name: "q", type: "string", required: true }] }];
    const input: KernelInput = makeKernelInput({ task: "Probe the source and report.", availableToolSchemas: SCHEMAS });
    const call = { text: "probing", toolCall: { name: "probe", args: { q: "x" } } };
    const tools = mockToolServiceLayer({
      execute: () => Effect.fail(new Error("Error: connection refused")),
      getTool: (name: string) => Effect.succeed({ name, description: "test", parameters: SCHEMAS[0]!.parameters }),
    });
    const trace = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(events, (xs) => [...xs, ev]));
        yield* runPass(reactKernel, input, { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "tool-recovery-e2e", modelId: "llama3.2:3b" });
        return (yield* Ref.get(events)).flatMap((e, i): TraceEvent[] => {
          const t = toTraceEvent(e, i);
          return t ? [t] : [];
        });
      }).pipe(Effect.provide(Layer.mergeAll(TestLLMServiceLayer([call, call, call, { text: "The probe kept failing." }]), tools, EventBusLive))),
    );
    const recoverySignals = trace.flatMap((e) =>
      e.kind === "harness-signal-injected" && e.origin.startsWith("tool-recovery:") ? [e] : [],
    );
    expect(recoverySignals.length).toBeGreaterThan(0);
    expect(recoverySignals.map((e) => e.origin)).toContain("tool-recovery:switch");
    // One branch signal per turn at most.
    const perIter = new Map<number, number>();
    for (const e of recoverySignals) perIter.set(e.iter, (perIter.get(e.iter) ?? 0) + 1);
    expect([...perIter.values()].every((n) => n === 1)).toBe(true);
  });
});
