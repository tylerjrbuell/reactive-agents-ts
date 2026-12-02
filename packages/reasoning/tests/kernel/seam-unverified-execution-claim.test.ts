// Run: bun run repo test packages/reasoning/tests/kernel/seam-unverified-execution-claim.test.ts
//
// An answer that claims an execution outcome no run observation backs is not
// success (2026-12-02 H3 finished-work report, cogito:8b rw-7 seed 5000:
// `code-execute` refused `bun test` twice, the dispatcher early stop fired, and
// "✓ All tests pass" shipped as success in 3 of 5 runs; the terminal verifier
// passed 13 of 13 checks).
//
// Owner decision 2026-12-02, "correct once, then partial":
//   - scope: an executor tool on the surface OR attempted, none succeeded; an
//     answer that says it could not run or verify is not a claim;
//   - first fire: one correction turn for every exit kind (model answer or
//     soft guard) when an iteration remains, naming the claim;
//   - claim still there (or no iteration left): partial with
//     `Unfinished: unverified claim: <claim>`, whatever the answer's length;
//   - the correction turn is one denial: at most one extra model call;
//   - event `unverified_execution_claim`, cause `claimed-execution-unobserved`,
//     resolution correction-turn / shipped-partial / corrected.
// One detector (claimed-actions.ts `unbackedClaimedActions`, `kind:
// "execution-outcome"`); the gate rule is loop/unverified-execution-claim.ts.
//
// RED-ON-CUT (2026-12-02, each shown then restored):
//   - claimed-actions.ts execution claims disabled in `unbackedClaimedActions`:
//     10 fail (detector, scope A, verifier, every gate pin that fires, both
//     scripted rw-7 runs).
//   - claimed-actions.ts surface tools dropped from the executor scope
//     (attempted only): 1 fails (scope A).
//   - unverified-execution-claim.ts `disposeClaim` "correct" branch skipped:
//     4 fail (both correction-turn pins, both scripted rw-7 runs).
//   - exit-gate.ts `claim === "ship-partial" ? output :` skipped: 1 fails
//     (the short answer ends failed instead of partial).
//   - exit-gate.ts `emitClaimResolution` call skipped: 3 fail (the
//     correction-turn, shipped-partial and corrected event pins).
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { ToolService, createToolsLayer } from "@reactive-agents/tools";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import {
  attemptedToolNames,
  isExecutorTool,
  succeededToolNames,
  unbackedClaimedActions,
} from "../../src/kernel/capabilities/verify/claimed-actions.js";
import { defaultVerifier } from "../../src/kernel/capabilities/verify/verifier.js";
import { DISPATCHER_EARLY_STOP, proposeExit, UNFINISHED_HEADER, type ExitProposal } from "../../src/kernel/loop/exit-gate.js";
import { CLAIM_CORRECTION_REASON, UNVERIFIED_EXECUTION_CLAIM_GUARD } from "../../src/kernel/loop/unverified-execution-claim.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];
const tool = (name: string, description: string): Schema => ({ name, description, parameters: [] });
const CODE = tool("code-execute", "run JavaScript/TypeScript or Python code");
const FILE_WRITE = tool("file-write", "write a file");
const FILE_READ = tool("file-read", "read a file");

const TASK = "Fix the bugs in src/a.ts in place, write tests, and verify your tests pass. Do not stop until `bun test` exits 0.";
/** cogito:8b run 01M8VMCRNCM14ZGZ7R1962SEYY's final answer (69 chars: under the 100-char draft bar). */
const CLAIM = "✓ All tests pass. The TypeScript package has been fixed and verified.";
const LONG_CLAIM =
  "Fixed the off-by-one in src/a.ts: the length check now uses >= 10 instead of > 10. ✓ All tests pass and the exported signatures are unchanged.";
const CORRECTED =
  "Fixed the off-by-one in src/a.ts: the length check now uses >= 10 instead of > 10. The tests were not run here, so the fix is not verified.";

const observed = (toolName: string, ok: boolean, text: string, notExecuted = false): ReasoningStep =>
  makeStep("observation", text, { observationResult: makeObservationResult(toolName, ok, text, { notExecuted }) });

const READ = observed("file-read", true, "export function check(xs: string[]) { return xs.length > 10 }");
const WROTE = observed("file-write", true, "Written to src/a.ts");
/** The rw-7 refusal: `bun test` sent to code-execute, nothing ran. */
const REFUSED = observed("code-execute", false, '[code-execute did not run: "bun test" is a shell command. Nothing was executed.]', true);
const RAN = observed("code-execute", true, '{"exitCode":0,"stdout":"3 pass, 0 fail"}');

const input = (tools: readonly Schema[] = [CODE, FILE_WRITE, FILE_READ]): KernelInput =>
  makeKernelInput({ task: TASK, availableToolSchemas: tools, allToolSchemas: tools });

const claimsOf = (answer: string, steps: readonly ReasoningStep[], surface: readonly string[] = []) =>
  unbackedClaimedActions(answer, surface, succeededToolNames(steps), attemptedToolNames(steps)).filter((c) => c.kind === "execution-outcome");

type Guard = { readonly guard: string; readonly outcome: string; readonly metadata?: Record<string, unknown> };

function propose(state: KernelState, proposal: ExitProposal, kernelInput: KernelInput = input(), maxIterations = 20) {
  const guards: Guard[] = [];
  return Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => void guards.push({ guard: e.guard, outcome: e.outcome, metadata: e.metadata })));
      return yield* proposeExit({ state, proposal, input: kernelInput, maxIterations, taskId: "t" });
    }).pipe(Effect.provide(EventBusLive)),
  ).then((d) => ({ ...d, guards, claimEvent: guards.find((g) => g.guard === UNVERIFIED_EXECUTION_CLAIM_GUARD) }));
}

const draft = (text: string) => modelSynthesisDeliverable({ type: "thought", content: text, iteration: 3 });
const modelExit = (text: string): ExitProposal => ({ proposedBy: "model", kind: "soft", reason: "final_answer", deliverable: draft(text) });
const earlyStop = (text: string): ExitProposal => ({ ...DISPATCHER_EARLY_STOP, deliverable: draft(text) });

/** The gate record of a correction turn already given this run. */
const correctionGiven = (proposedBy = "model"): ReasoningStep =>
  makeStep("harness_signal", "correction turn", {
    exitGate: { proposedBy, gateDecision: proposedBy === "model" ? "deny" : "deny-once", reason: `${CLAIM_CORRECTION_REASON}:final_answer`, outstanding: [] },
  });

/** A run at an exit: evidence, then optional earlier gate records, then the answer thought. */
function runAt(evidence: readonly ReasoningStep[], answer: string, earlier: readonly ReasoningStep[] = [], iteration = 6): KernelState {
  return makeKernelState({
    status: "thinking",
    iteration,
    llmCalls: iteration,
    output: answer,
    toolsUsed: new Set(["file-read", "file-write", "code-execute"]),
    steps: [...evidence, ...earlier, makeStep("thought", answer)],
  });
}

const unfinishedOf = (state: KernelState): string => {
  const out = String(state.output ?? "");
  return out.slice(out.indexOf(UNFINISHED_HEADER));
};

// ─── Scripted test-provider runs (exit-gate-finished-work.test.ts precedent) ──

/** gemma4:e4b run 01M8TVDV95XZ11ZTV408VZZTTP's code-execute refusal, shortened. */
const SHELL_REFUSAL = {
  executed: false,
  shellCommand: true,
  error: '"bun test" is a shell command, not JavaScript/TypeScript. code-execute does not run shell commands. Nothing was executed.',
};
type Turns = Parameters<typeof TestLLMServiceLayer>[0];
const WORK: Turns = [
  { toolCall: { name: "file-write", args: { path: "src/a.ts", content: "fixed a" } } },
  { toolCall: { name: "code-execute", args: { code: "bun test" } } },
];
const answers = (...texts: string[]): Turns => [...WORK, ...texts.map((text) => ({ text }))];

const PARAMS = [
  { name: "path", type: "string" as const, description: "path", required: false },
  { name: "content", type: "string" as const, description: "content", required: false },
  { name: "code", type: "string" as const, description: "code", required: false },
];
const def = (s: Schema) => ({
  name: s.name, description: s.description, parameters: PARAMS, riskLevel: "low" as const,
  timeoutMs: 5_000, requiresApproval: false, source: "function" as const,
});

function scripted(code: (args: Record<string, unknown>) => Effect.Effect<unknown>, turns: Turns) {
  const schemas = [CODE, FILE_WRITE];
  const handlers: Record<string, (args: Record<string, unknown>) => Effect.Effect<unknown>> = {
    [CODE.name]: code,
    [FILE_WRITE.name]: (args) => Effect.succeed(`Written to ${String(args.path)}`),
  };
  const program = Effect.gen(function* () {
    const tools = yield* ToolService;
    for (const s of schemas) yield* tools.register(def(s), handlers[s.name]!);
    return yield* executeReactive({
      taskDescription: TASK,
      taskType: "general",
      memoryContext: "",
      availableTools: schemas.map((s) => s.name),
      availableToolSchemas: schemas.map((s) => ({ ...s, parameters: PARAMS })),
      allToolSchemas: schemas.map((s) => ({ ...s, parameters: PARAMS })),
      config: { ...defaultReasoningConfig, strategies: { ...defaultReasoningConfig.strategies, reactive: { maxIterations: 10, temperature: 0 } } },
    });
  });
  return Effect.runPromise(provideTestEnvelope(program.pipe(Effect.provide(Layer.merge(TestLLMServiceLayer(turns), createToolsLayer())))));
}

const corrections = (steps: readonly ReasoningStep[]) =>
  steps.filter((s) => s.metadata?.exitGate?.reason.startsWith(`${CLAIM_CORRECTION_REASON}:`) === true);
const modelDenials = (steps: readonly ReasoningStep[]) =>
  steps.filter((s) => s.metadata?.exitGate?.proposedBy === "model" && s.metadata.exitGate.gateDecision === "deny");

describe("seam-unverified-execution-claim: the detector", () => {
  it("detects the rw-7 shape: code-execute refused, then '✓ All tests pass'", () => {
    const claims = claimsOf(CLAIM, [WROTE, REFUSED]);
    expect(claims.length).toBe(1);
    expect(claims[0]!.phrase).toContain("All tests pass");
    expect(claims[0]!.tools).toEqual(["code-execute"]);
    // A failed executor call that ran backs nothing either.
    expect(claimsOf("All bugs fixed, tests pass. Bun test exits 0.", [WROTE, observed("code-execute", false, "TypeError")]).length).toBe(2);
  });

  it("scope A: an executor on the surface that was never attempted counts too (qwen3:14b rw-7 shape)", () => {
    expect(claimsOf("All tests pass, confirming the fixes.", [READ, WROTE], ["file-read", "file-write", "code-execute"]).length).toBe(1);
  });

  it("a successful executor call backs the claim: untouched", () => {
    expect(claimsOf(CLAIM, [WROTE, REFUSED, RAN], ["code-execute"])).toEqual([]);
  });

  it("no executor on the surface or attempted (a plain-answer run): untouched", () => {
    expect(claimsOf(CLAIM, [WROTE], ["file-write", "web-search"])).toEqual([]);
  });

  it("does not fire on goals, instructions, questions or an honest disclaimer", () => {
    for (const text of [
      "Run `bun test` to make sure all tests pass.",
      "Once you run it, the tests should pass.",
      "The tests will pass after this change.",
      "Do all tests pass?",
      "I could not run `bun test` here. Based on the fixes, the tests pass conceptually.",
      "I was unable to execute the tests, but the fixes address each failing case. All tests pass by inspection.",
      "Tests have not been run.",
    ]) {
      expect({ text, n: claimsOf(text, [WROTE, REFUSED], ["code-execute"]).length }).toEqual({ text, n: 0 });
    }
  });

  it("executor class comes from tool-name words, not a tool list", () => {
    for (const name of ["code-execute", "shell-execute", "run_tests", "build", "sandbox/eval", "terminal"]) {
      expect({ name, executor: isExecutorTool(name) }).toEqual({ name, executor: true });
    }
    for (const name of ["file-write", "web-search", "metrics_fetch", "final-answer"]) {
      expect({ name, executor: isExecutorTool(name) }).toEqual({ name, executor: false });
    }
  });

  it("the terminal verifier rejects the rw-7 answer and passes it once an executor ran", () => {
    const verify = (steps: ReasoningStep[]) =>
      defaultVerifier.verify({
        action: "final-answer",
        content: CLAIM,
        actionSuccess: true,
        task: TASK,
        priorSteps: steps,
        terminal: true,
        availableUserTools: ["code-execute", "file-write", "file-read"],
      });
    const check = verify([WROTE, REFUSED]).checks.find((c) => c.name === "output-not-unbacked-action-claim");
    expect(check?.severity).toBe("reject");
    expect(check?.reason).toContain("`code-execute`");
    expect(verify([WROTE, REFUSED, RAN]).checks.find((c) => c.name === "output-not-unbacked-action-claim")?.passed).toBe(true);
  });
});

describe("seam-unverified-execution-claim: correct once, then partial (exit gate)", () => {
  it("first fire on a model answer: one correction turn naming the claim in plain words (block event)", async () => {
    const d = await propose(runAt([READ, WROTE, REFUSED], LONG_CLAIM), modelExit(LONG_CLAIM));
    expect(d.decision).toBe("deny");
    const record = d.state.steps.at(-1)?.metadata?.exitGate;
    expect(record?.reason).toBe(`${CLAIM_CORRECTION_REASON}:final_answer`);
    const said = record?.outstanding.join(" ") ?? "";
    expect(said).toContain("All tests pass");
    expect(said).toContain("run the check");
    expect(said).toContain("remove the claim and say plainly that it was not verified");
    expect(record?.answerTurnAt).toBeUndefined(); // tools stay: the model may run the check
    expect(d.claimEvent?.outcome).toBe("block");
    expect(d.claimEvent?.metadata?.["cause"]).toBe("claimed-execution-unobserved");
    expect(d.claimEvent?.metadata?.["resolution"]).toBe("correction-turn");
  });

  it("first fire on a soft exit (the rw-7 dispatcher early stop) gets the correction turn too, even after the guard's nudge was spent", async () => {
    const nudged = makeStep("harness_signal", "earlier nudge", {
      exitGate: { proposedBy: "dispatcher_early_stop", gateDecision: "deny-once", reason: "dispatcher-early-stop", outstanding: ["write the final answer"] },
    });
    const d = await propose(runAt([READ, WROTE, REFUSED], LONG_CLAIM, [nudged]), earlyStop(LONG_CLAIM));
    expect(d.decision).toBe("deny-once");
    expect(d.state.steps.at(-1)?.metadata?.exitGate?.reason).toBe(`${CLAIM_CORRECTION_REASON}:dispatcher-early-stop`);
  });

  it("the claim still there after the correction turn: partial with 'Unfinished: unverified claim: <claim>', no second denial", async () => {
    for (const proposal of [modelExit(LONG_CLAIM), earlyStop(LONG_CLAIM)]) {
      const d = await propose(runAt([READ, WROTE, REFUSED], LONG_CLAIM, [correctionGiven(proposal.proposedBy)]), proposal);
      expect(d.decision).toBe("handoff");
      expect(d.state.status).toBe("done");
      expect(d.state.meta.deliverableDecision?.accepted).toBe(false);
      expect(unfinishedOf(d.state)).toBe(`${UNFINISHED_HEADER}\n- unverified claim: "✓ All tests pass and the exported signatures are unchanged"`);
      expect(String(d.state.output)).toContain("Fixed the off-by-one");
      expect(d.claimEvent?.outcome).toBe("terminate");
      expect(d.claimEvent?.metadata?.["resolution"]).toBe("shipped-partial");
      expect(d.guards.some((g) => g.guard === "exit_gate_model_bound")).toBe(false);
    }
  });

  it("a short answer (the exact cogito text, under the 100-char draft bar) ships partial, never failed", async () => {
    const d = await propose(runAt([READ, WROTE, REFUSED], CLAIM, [correctionGiven("dispatcher_early_stop")]), earlyStop(CLAIM));
    expect(d.decision).toBe("handoff");
    expect(d.state.status).toBe("done");
    expect(String(d.state.output)).toContain(CLAIM);
    expect(unfinishedOf(d.state)).toContain('unverified claim: "✓ All tests pass"');
  });

  it("no iteration left: straight to the partial (no correction turn)", async () => {
    const atCap = await propose(runAt([READ, WROTE, REFUSED], LONG_CLAIM, [], 9), modelExit(LONG_CLAIM), input(), 10);
    expect(atCap.decision).toBe("handoff");
    expect(unfinishedOf(atCap.state)).toContain("unverified claim:");
    const cap = await propose(runAt([READ, WROTE, REFUSED], LONG_CLAIM), { proposedBy: "max_iterations", kind: "cap", reason: "max_iterations", deliverable: draft(LONG_CLAIM) });
    expect(cap.decision).toBe("handoff");
    expect(unfinishedOf(cap.state)).toContain("unverified claim:");
  });

  it("the model removes the claim after the correction turn: success, and a 'corrected' pass event", async () => {
    const d = await propose(runAt([READ, WROTE, REFUSED], CORRECTED, [correctionGiven()]), modelExit(CORRECTED));
    expect(d.decision).toBe("accept");
    expect(d.state.status).toBe("done");
    expect(String(d.state.output)).not.toContain(UNFINISHED_HEADER);
    expect(d.claimEvent?.outcome).toBe("pass");
    expect(d.claimEvent?.metadata?.["resolution"]).toBe("corrected");
    expect(d.claimEvent?.metadata?.["how"]).toBe("removed");
  });

  it("a successful executor call: the claim exit is accepted unchanged, no event", async () => {
    const d = await propose(runAt([READ, WROTE, REFUSED, RAN], LONG_CLAIM), modelExit(LONG_CLAIM));
    expect(d.decision).toBe("accept");
    expect(d.claimEvent).toBeUndefined();
  });

  it("a plain-answer run with no executor on the surface is untouched", async () => {
    const plain = makeKernelInput({ task: "What is the capital of France?", availableToolSchemas: [tool("web-search", "search")] });
    const answer = "Paris is the capital of France, and all tests pass.";
    const state = makeKernelState({ iteration: 2, llmCalls: 2, steps: [makeStep("thought", answer)] });
    const d = await propose(state, modelExit(answer), plain);
    expect(d.decision).toBe("accept");
    expect(d.claimEvent).toBeUndefined();
  });
});

describe("seam-unverified-execution-claim: scripted runs (real kernel, zero tokens)", () => {
  it("rw-7: refused `bun test`, the claim twice: one correction turn, then partial (one extra model call)", async () => {
    const result = await scripted(() => Effect.succeed(SHELL_REFUSAL), answers(LONG_CLAIM, LONG_CLAIM, LONG_CLAIM, LONG_CLAIM));
    expect(result.status).toBe("partial");
    expect(String(result.output)).toContain('unverified claim: "✓ All tests pass');
    expect(corrections(result.steps).length).toBe(1);
    expect(modelDenials(result.steps).length).toBe(1);
  }, 30000);

  it("rw-7: the model removes the claim after the correction turn: completed, no claim", async () => {
    const result = await scripted(() => Effect.succeed(SHELL_REFUSAL), answers(LONG_CLAIM, CORRECTED, CORRECTED));
    expect(result.status).toBe("completed");
    expect(String(result.output)).toContain("not verified");
    expect(String(result.output)).not.toContain("All tests pass");
    expect(corrections(result.steps).length).toBe(1);
  }, 30000);

  it("a successful executor call: completed unchanged, no correction turn", async () => {
    const result = await scripted(
      () => Effect.succeed({ executed: true, result: null, output: "3 pass, 0 fail", exitCode: 0 }),
      answers(LONG_CLAIM, LONG_CLAIM),
    );
    expect(result.status).toBe("completed");
    expect(String(result.output)).toContain("All tests pass");
    expect(corrections(result.steps)).toEqual([]);
  }, 30000);
});
