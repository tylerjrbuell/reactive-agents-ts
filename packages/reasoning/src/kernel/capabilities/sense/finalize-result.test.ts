import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { deliverableToContent, sentinelDeliverable, EventBus, EventBusLive } from "@reactive-agents/core";
import { judgeStrategyDelivery } from "../verify/strategy-delivery.js";
import { capStatusUnderVerdict } from "../../state/completion-envelope.js";
import type { TaskContract } from "@reactive-agents/core";
import { finalizeStrategyResult, finalizePausedStrategyResult } from "./finalize-result.js";
import type { JudgedReasoningResult, StrategyTerminalInput } from "./finalize-result.js";
import { provideTestEnvelope, buildRunEnvelope } from "../../envelope/run-envelope.js";
import type { ReasoningResult, ReasoningStep } from "../../../types/index.js";
import type { RunLedger } from "../../ledger/run-ledger.js";
import { projectStepsToLedger } from "../../ledger/step-projection.js";
import { makeStep, buildStrategyResult } from "./step-utils.js";
import { makeObservationResult } from "../../utils/observation-helpers.js";
import { compileRunContract } from "../../contract/run-contract.js";
import { openStrategyContract } from "../../contract/strategy-contract.js";
import type { TerminalOutcome } from "../../state/terminal-outcome.js";

// @ts-expect-error — the brand symbol must stay module-private; exporting it
// would defeat the mint (a direct type import must fail to compile, not just
// the derived-type witness below).
import type { Judged } from "./finalize-result.js";

const baseParams = {
  strategy: "reactive" as const,
  steps: [],
  output: "The answer is 42.",
  status: "completed" as const,
  start: 0,
  totalTokens: 10,
  totalCost: 0,
  // The terminal input the substrate always builds (StrategyTerminalInput).
  taskId: "finalize-test",
  requiredTools: [] as readonly string[],
  runLedger: [] as RunLedger,
  repairCapabilities: { perIteration: true },
};

/** The run ledger the substrate would hold for these steps (its settled projection). */
const ledgerOf = (steps: readonly ReasoningStep[]): RunLedger => projectStepsToLedger([], steps, 0);

describe("finalizeStrategyResult — the only mint of a judged result", () => {
  it("produces a result identical to buildStrategyResult's shape, plus a verdict record", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult(baseParams)),
    );
    expect(r.status).toBe("completed");
    expect(r.output).toBe("The answer is 42.");
    // No wither configured ⇒ judgment records and never enforces (Task 8's
    // zero-config invariant; see the dedicated describe block below).
    expect(r.metadata.verdict).toBeDefined();
    expect(r.metadata.verdict?.enforced).toBe(false);
  });

  it("a JudgedReasoningResult is assignable to ReasoningResult (consumers unchanged)", async () => {
    const r: JudgedReasoningResult = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult(baseParams)),
    );
    const plain: ReasoningResult = r; // must compile
    expect(plain.strategy).toBe("reactive");
  });

  it("witness: a plain ReasoningResult is NOT a JudgedReasoningResult", () => {
    const plain: ReasoningResult = {
      strategy: "reactive",
      steps: [],
      output: "x",
      metadata: { duration: 0, tokensUsed: 0, cost: 0, stepsCount: 0, confidence: 1 },
      status: "completed",
    };
    // @ts-expect-error — the brand is unexported; only finalizeStrategyResult mints it.
    const judged: JudgedReasoningResult = plain;
    expect(judged).toBeDefined(); // runtime no-op; the assertion is the compile error above
  });

  it("type-level: every terminal fact is a required input, never an optional side channel", () => {
    // Compile-time pin (src/ tests are typechecked): make any one fact optional
    // and `pinned` no longer accepts `true`. Runtime no-op.
    type RequiredKeys<T> = { [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K }[keyof T];
    type Facts = "taskId" | "requiredTools" | "runLedger" | "repairCapabilities";
    const pinned: [Facts] extends [RequiredKeys<StrategyTerminalInput>] ? true : false = true;
    expect(pinned).toBe(true);
  });

  it("records the declared repair gap when the strategy reports no per-iteration repair", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({ ...baseParams, repairCapabilities: { perIteration: false } }),
        buildRunEnvelope({ fabricationGuard: "block" }),
      ),
    );
    expect(r.metadata.verdict?.repairGaps).toEqual(["per-iteration"]);
  });

  describe("groundedOnRequired — the only computed branch (Fix 3)", () => {
    it("requiredTools declared + a successful matching required tool call ⇒ groundedOnRequired: true", async () => {
      const groundedStep = makeStep(
        "observation",
        "read the config file",
        { observationResult: makeObservationResult("file-read", true, "contents of config") },
      );
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            steps: [groundedStep],
            runLedger: ledgerOf([groundedStep]),
            requiredTools: ["file-read"],
          }),
        ),
      );
      expect(r.metadata.verdict?.groundedOnRequired).toBe(true);
      // A grounded run has nothing to flag as failed.
      expect(r.metadata.verdict?.failed).toEqual([]);
    });

    it("requiredTools declared + no successful matching step ⇒ groundedOnRequired: false", async () => {
      const unrelatedStep = makeStep(
        "observation",
        "listed the directory",
        { observationResult: makeObservationResult("list-directory", true, "a.txt, b.txt") },
      );
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            steps: [unrelatedStep],
            requiredTools: ["file-read"],
          }),
        ),
      );
      expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
    });
  });

  // ── Task 8: judgment goes live ──────────────────────────────────────────────
  //
  // This block WAS the "Task-3 inertness gate": it asserted that the identical
  // HOT config (requiredTools declared, nothing satisfies them, a guard
  // configured) left `enforced:false` and rode the caller's status/output
  // through untouched. Task 8 is what flipped it. The Task-3 comment said so
  // explicitly — "if this test ever goes green for the wrong reason, rewrite it
  // as a red-on-cut for enforcement, not delete it" — so it is rewritten here,
  // same fixture, opposite expectation, plus the three sibling cases that fence
  // the flip in (warn records, no-wither is untouched, grounded is untouched).
  describe("Task-8 enforcement gate — block-mode guard flips an ungrounded run", () => {
    const ABSTENTION = deliverableToContent(sentinelDeliverable("no_substantive_output"));

    it("block-mode guard + ungrounded run ⇒ status failed, empty output, cause on error, enforced:true", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [], // no successful file-read step
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.status).toBe("failed");
      expect(r.metadata.verdict?.enforced).toBe(true);
      expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
      expect(r.metadata.verdict?.failed).toEqual(["grounding-on-required"]);
      // Owner decision 2026-11-10: the harness never writes the answer. The
      // output is EMPTY — never the model's ungrounded claim, never a
      // harness-written sentence. The canonical abstention rendering is the
      // cause on `error`, followed by the failed checks, so the caller can say WHY.
      expect(r.output).toBe("");
      expect((r.metadata as Record<string, unknown>).harnessAuthoredOutput).toBeUndefined();
      // …and, like every empty-output failure, what was attempted.
      expect(r.error).toBe(
        `${ABSTENTION} Failed checks: grounding-on-required.\nWhat was attempted: no tool calls were made.`,
      );
      // Coherence: a failed result must not carry a "completed" confidence.
      expect(r.metadata.confidence).toBe(0.4);
    });

    it("warn-mode guard + ungrounded run ⇒ status unchanged, verdict records the failure", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [],
          }),
          buildRunEnvelope({ fabricationGuard: "warn" }),
        ),
      );
      // Recorded…
      expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
      expect(r.metadata.verdict?.failed).toEqual(["grounding-on-required"]);
      // …never enforced. `warn` is a reporting mode.
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.status).toBe(baseParams.status);
      expect(r.output).toBe(baseParams.output);
      expect(r.error).toBeUndefined();
    });

    it("no wither configured ⇒ enforced:false and result untouched (zero-config invariant)", async () => {
      // THE most important property in Task 8: a user who configured nothing
      // must see byte-identical behavior. Same ungrounded fixture as the
      // block-mode case above — the ONLY difference is the empty envelope.
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [],
          }),
          // No `fabricationGuard`, no `taskContract`, no `grounding`.
          buildRunEnvelope(),
        ),
      );
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.status).toBe(baseParams.status);
      expect(r.output).toBe(baseParams.output);
      expect(r.error).toBeUndefined();
      expect(r.metadata.confidence).toBe(0.8);
      // Judgment still OBSERVES (groundedOnRequired is computed unconditionally)
      // but records nothing as failed, because no wither asked it to.
      expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
      expect(r.metadata.verdict?.failed).toEqual([]);
      expect(r.metadata.verdict?.contractSatisfied).toBeUndefined();
    });

    it("grounded run + block guard ⇒ untouched", async () => {
      const groundedStep = makeStep("observation", "read the config file", {
        observationResult: makeObservationResult("file-read", true, "contents of config"),
      });
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [groundedStep],
            runLedger: ledgerOf([groundedStep]),
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.metadata.verdict?.groundedOnRequired).toBe(true);
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.metadata.verdict?.failed).toEqual([]);
      expect(r.status).toBe("completed");
      expect(r.output).toBe(baseParams.output);
    });

    it("no requiredTools declared + block guard ⇒ nothing to ground against, untouched", async () => {
      // A pure Q&A run declares no required tools; the grounding verdict is not
      // computed at all, so block-mode has no basis to flip anything.
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({ ...baseParams, steps: [] }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.metadata.verdict?.groundedOnRequired).toBeUndefined();
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.status).toBe("completed");
      expect(r.output).toBe(baseParams.output);
    });

    it("an already-failed result is left alone (the honest error survives)", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            status: "failed",
            output: "partial notes",
            error: "LLM stream failed at iteration 2: provider 413",
            requiredTools: ["file-read"],
            steps: [],
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      // Judgment records the ungrounded finding…
      expect(r.metadata.verdict?.failed).toEqual(["grounding-on-required"]);
      // …but does not overwrite a run that already failed for a real reason.
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.error).toBe("LLM stream failed at iteration 2: provider 413");
      expect(r.output).toBe("partial notes");
    });

    it("a strategy that carries NO requiredTools still judges against the declared contract's", async () => {
      // `direct` hard-codes `requiredTools: []` (DirectInput has no such field),
      // so without the contract fallback an envelope-declared required tool
      // would enforce on plan-execute and stay silent on direct — the exact
      // input-interface-omission defect class the cascade closes.
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({ ...baseParams, requiredTools: [], steps: [] }),
          buildRunEnvelope({
            fabricationGuard: "block",
            taskContract: {
              prompt: "Add the numbers",
              tools: [{ kind: "required", name: "add" }],
              success: { type: "regex", pattern: "5" },
            },
          }),
        ),
      );
      expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
      expect(r.metadata.verdict?.enforced).toBe(true);
      expect(r.status).toBe("failed");
      expect(r.output).toBe("");
      expect(r.error).toStartWith(ABSTENTION);
    });

    it("a PAUSED run is never flipped — the pause is a clean terminal, not a fabrication", async () => {
      // A HITL pause has (by construction) not yet called the required tool.
      // Enforcing on it would convert every approval gate under
      // `.withFabricationGuard("block")` into a failed run and destroy the
      // resume rails.
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizePausedStrategyResult({
            strategy: "reactive",
            steps: [],
            pause: {
              reason: "awaiting-approval",
              output: "Run paused — awaiting human approval.",
              awaitingApprovalFor: { gateId: "g1", toolName: "file-write", args: {} },
            },
            start: 0,
            totalTokens: 0,
            totalCost: 0,
            taskId: "paused-test",
            requiredTools: ["file-read"],
            runLedger: [],
            repairCapabilities: { perIteration: true },
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.status).toBe("completed");
      expect(r.output).toBe("Run paused — awaiting human approval.");
      expect(r.metadata.verdict?.enforced).toBe(false);
      const meta = r.metadata as { awaitingApprovalFor?: { toolName: string } };
      expect(meta.awaitingApprovalFor?.toolName).toBe("file-write");
    });

    // ── The adaptive relay route (review fix 1) ──────────────────────────────
    //
    // `adaptive` re-mints its sub-strategy's result and relays the pause
    // descriptors through `extraMetadata` ONLY — it passes neither `pause` nor
    // `kernelMeta`. A fence reading `params` alone therefore did not fire, and a
    // PAUSED adaptive run under `.withFabricationGuard("block")` was flipped to
    // `status:"failed"` with the abstention sentinel replacing the pause
    // message (reproduced 2026-07-22). That is the fe5dc93b defect class.
    //
    // Cutting the `base.metadata.awaiting*` reads in `finalize-result.ts` turns
    // both of these red.
    it("adaptive shape: pause relayed via extraMetadata ONLY is still fenced (not flipped)", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            strategy: "adaptive",
            output: "Run paused — awaiting human approval.",
            requiredTools: ["file-write"],
            steps: [], // paused BEFORE the gated call ran — by construction ungrounded
            extraMetadata: {
              selectedStrategy: "reactive",
              fallbackOccurred: false,
              terminatedBy: "end_turn",
              rawTerminatedBy: "awaiting-approval",
              awaitingApprovalFor: { gateId: "g1", toolName: "file-write", args: {} },
            },
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.status).toBe("completed");
      expect(r.output).toBe("Run paused — awaiting human approval.");
      expect(r.error).toBeUndefined();
      // The resume rails survive — a paused run must stay resumable.
      const meta = r.metadata as {
        awaitingApprovalFor?: { gateId: string };
        terminatedBy?: string;
      };
      expect(meta.awaitingApprovalFor?.gateId).toBe("g1");
      expect(meta.terminatedBy).toBe("end_turn");
    });

    it("adaptive shape: an INTERACTION pause relayed via extraMetadata is fenced too", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            strategy: "adaptive",
            output: "Run paused — awaiting your input.",
            requiredTools: ["file-write"],
            steps: [],
            extraMetadata: {
              awaitingInteractionFor: {
                interactionId: "i1",
                kind: "text",
                prompt: "Which file?",
                schemaJson: "{}",
              },
            },
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.status).toBe("completed");
      expect(r.output).toBe("Run paused — awaiting your input.");
    });

    // ── Enforced terminal coherence (review fix 2) ───────────────────────────
    //
    // The enforced re-mint spreads `...params`, so a relayed
    // `extraMetadata.terminatedBy: "final_answer"` used to survive the flip:
    // `status:"failed"` beside `terminatedBy:"final_answer"`, which
    // `resolveGoalAchieved` (runtime/src/builder/helpers.ts) maps to `true` and
    // `local-learning.ts` counts as a non-failure. An enforced honest
    // abstention reported SUCCESS downstream.
    it("an ENFORCED result reports the honest terminal, never a success-shaped terminatedBy", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [],
            extraMetadata: {
              selectedStrategy: "reactive",
              terminatedBy: "final_answer",
              rawTerminatedBy: "final_answer",
            },
          }),
          buildRunEnvelope({ fabricationGuard: "block" }),
        ),
      );
      expect(r.metadata.verdict?.enforced).toBe(true);
      expect(r.status).toBe("failed");
      const meta = r.metadata as {
        terminatedBy?: string;
        rawTerminatedBy?: string;
        selectedStrategy?: string;
      };
      // `"abstained"` is the legal TerminatedBy literal deriveGoalAchieved maps
      // to `false` — the run honestly declined.
      expect(meta.terminatedBy).toBe("abstained");
      expect(meta.terminatedBy).not.toBe("final_answer");
      expect(meta.rawTerminatedBy).toBe("abstained");
      // Everything else the strategy relayed is untouched.
      expect(meta.selectedStrategy).toBe("reactive");
    });

    it("a NON-enforced result keeps its relayed terminatedBy verbatim", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [],
            extraMetadata: { terminatedBy: "final_answer", rawTerminatedBy: "final_answer" },
          }),
          buildRunEnvelope({ fabricationGuard: "warn" }),
        ),
      );
      expect(r.metadata.verdict?.enforced).toBe(false);
      const meta = r.metadata as { terminatedBy?: string; rawTerminatedBy?: string };
      expect(meta.terminatedBy).toBe("final_answer");
      expect(meta.rawTerminatedBy).toBe("final_answer");
    });

    // ── "off" is an opt-OUT, not a configuration (review fix 3) ──────────────
    it("fabricationGuard 'off' records NOTHING on `failed` (an opt-out must not arm enforcement)", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            requiredTools: ["file-read"],
            steps: [],
          }),
          buildRunEnvelope({ fabricationGuard: "off" }),
        ),
      );
      // The observation is still computed (it is free and informational)…
      expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
      // …but `failed` is the ENFORCEMENT basis, so an opt-out records nothing.
      expect(r.metadata.verdict?.failed).toEqual([]);
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.status).toBe(baseParams.status);
      expect(r.output).toBe(baseParams.output);
    });

    // ── Auxiliary passes are fragments, not terminals (review C1) ────────────
    //
    // Two production builders emit passes whose grounding evidence lives in a
    // DIFFERENT pass, and both carry the envelope:
    //
    //   1. `runtime/.../verification-think-retry.ts` — `availableTools: []`,
    //      `maxIterations: 1`, no `requiredTools`. It CANNOT call a tool, so
    //      `requiredToolsForJudgment` fell through to the declared contract's
    //      required tools and found zero grounded calls in the retry's empty
    //      steps.
    //   2. `runtime/.../reasoning-harness-hooks.ts` — continuation passes that
    //      DO pass `requiredTools: effectiveRequiredTools` and refine prose
    //      without re-calling the tool (the normal case).
    //
    // In both, a run that wrote the file and answered correctly on pass 1 was
    // flipped to `status:"failed"` with the abstention sentinel — an
    // honest-sounding "I could not ground an answer" about a run that did.
    //
    // Cutting `!auxiliary` from the `enforced` conjunction in
    // `finalize-result.ts` turns both of these red.
    describe("auxiliaryPass fence — a fragment is never judged as the run's terminal", () => {
      it("verification-retry shape (contract fallback): the revised answer survives", async () => {
        const r = await Effect.runPromise(
          provideTestEnvelope(
            finalizeStrategyResult({
              ...baseParams,
              // Exactly what `verification-think-retry.ts` produces: no steps
              // (tool-less by construction) and no requiredTools of its own.
              steps: [],
              requiredTools: [],
              output: "<the revised answer>",
            }),
            buildRunEnvelope({
              fabricationGuard: "block",
              taskContract: {
                prompt: "Write the report to disk",
                tools: [{ kind: "required", name: "file-write" }],
                success: { type: "regex", pattern: "." },
              },
              auxiliaryPass: true,
            }),
          ),
        );
        expect(r.status).toBe("completed");
        expect(r.output).toBe("<the revised answer>");
        expect(r.error).toBeUndefined();
        expect(r.metadata.verdict?.enforced).toBe(false);
        // The observation is NOT hidden — it is recorded, and `auxiliaryPass`
        // names why it did not bite.
        expect(r.metadata.verdict?.groundedOnRequired).toBe(false);
        expect(r.metadata.verdict?.failed).toEqual(["grounding-on-required"]);
        expect(r.metadata.verdict?.auxiliaryPass).toBe(true);
      });

      it("continuation shape (explicit requiredTools): the refined answer survives", async () => {
        const r = await Effect.runPromise(
          provideTestEnvelope(
            finalizeStrategyResult({
              ...baseParams,
              // `reasoning-harness-hooks.ts` DOES forward requiredTools, so no
              // contract is needed to reproduce this half.
              steps: [],
              requiredTools: ["file-write"],
              output: "The report is written and says X. (refined)",
            }),
            buildRunEnvelope({ fabricationGuard: "block", auxiliaryPass: true }),
          ),
        );
        expect(r.status).toBe("completed");
        expect(r.output).toBe("The report is written and says X. (refined)");
        expect(r.metadata.verdict?.enforced).toBe(false);
        expect(r.metadata.verdict?.auxiliaryPass).toBe(true);
      });

      it("the SAME fixtures WITHOUT the flag still enforce (the fence does not weaken terminals)", async () => {
        // The control for both cases above. A terminal pass with the identical
        // shape is still flipped — `auxiliaryPass` narrows nothing but the two
        // fragment builders.
        const contractCase = await Effect.runPromise(
          provideTestEnvelope(
            finalizeStrategyResult({
              ...baseParams,
              steps: [],
              requiredTools: [],
              output: "<the revised answer>",
            }),
            buildRunEnvelope({
              fabricationGuard: "block",
              taskContract: {
                prompt: "Write the report to disk",
                tools: [{ kind: "required", name: "file-write" }],
                success: { type: "regex", pattern: "." },
              },
            }),
          ),
        );
        expect(contractCase.metadata.verdict?.enforced).toBe(true);
        expect(contractCase.status).toBe("failed");
        expect(contractCase.metadata.verdict?.auxiliaryPass).toBeUndefined();

        const requiredToolsCase = await Effect.runPromise(
          provideTestEnvelope(
            finalizeStrategyResult({
              ...baseParams,
              steps: [],
              requiredTools: ["file-write"],
            }),
            buildRunEnvelope({ fabricationGuard: "block" }),
          ),
        );
        expect(requiredToolsCase.metadata.verdict?.enforced).toBe(true);
        expect(requiredToolsCase.status).toBe("failed");
      });

      it("an auxiliary pass that IS grounded is reported clean, not merely unjudged", async () => {
        const groundedStep = makeStep("observation", "wrote the report", {
          observationResult: makeObservationResult("file-write", true, "ok"),
        });
        const r = await Effect.runPromise(
          provideTestEnvelope(
            finalizeStrategyResult({
              ...baseParams,
              steps: [groundedStep],
              runLedger: ledgerOf([groundedStep]),
              requiredTools: ["file-write"],
            }),
            buildRunEnvelope({ fabricationGuard: "block", auxiliaryPass: true }),
          ),
        );
        expect(r.metadata.verdict?.groundedOnRequired).toBe(true);
        expect(r.metadata.verdict?.failed).toEqual([]);
        expect(r.metadata.verdict?.auxiliaryPass).toBe(true);
        expect(r.metadata.verdict?.enforced).toBe(false);
      });

      it("zero-config is untouched by the flag (no guard ⇒ nothing recorded, nothing flipped)", async () => {
        const r = await Effect.runPromise(
          provideTestEnvelope(
            finalizeStrategyResult({ ...baseParams, steps: [], requiredTools: ["file-write"] }),
            buildRunEnvelope({ auxiliaryPass: true }),
          ),
        );
        expect(r.metadata.verdict?.enforced).toBe(false);
        expect(r.metadata.verdict?.failed).toEqual([]);
        expect(r.status).toBe(baseParams.status);
        expect(r.output).toBe(baseParams.output);
      });
    });

    // ── The load-bearing property, asserted STRUCTURALLY ─────────────────────
    //
    // The per-field checks above can only catch what they name. This one diffs
    // the WHOLE metadata object against `buildStrategyResult`'s, so any future
    // enforcement-path field (like Fix 2's `terminatedBy` override) that leaks
    // into the zero-config path fails here even though no test mentions it.
    // `duration` is wall-clock and `verdict` is the one sanctioned addition.
    it("zero-config: the mint is byte-identical to buildStrategyResult (whole-metadata diff)", async () => {
      const params = {
        ...baseParams,
        strategy: "adaptive" as const,
        requiredTools: ["file-read"],
        extraMetadata: {
          selectedStrategy: "reactive",
          terminatedBy: "final_answer",
          rawTerminatedBy: "final_answer",
        },
      };
      const plain = buildStrategyResult(params);
      const strip = (m: Record<string, unknown>): Record<string, unknown> => {
        const { verdict: _verdict, duration: _duration, extensions, ...rest } = m;
        // Ratified additive field: only `extensions.terminalOutcome` (+ nothing else) may be added.
        const { terminalOutcome: _outcome, ...otherExt } = (extensions ?? {}) as Record<string, unknown>;
        return Object.keys(otherExt).length > 0 ? { ...rest, extensions: otherExt } : rest;
      };
      // Both "no RunEnvelope in context" and "an envelope with nothing set".
      for (const envelope of [undefined, buildRunEnvelope({})]) {
        const judged = await Effect.runPromise(
          provideTestEnvelope(finalizeStrategyResult(params), envelope),
        );
        expect(judged.status).toBe(plain.status);
        expect(judged.output).toBe(plain.output);
        expect(judged.error).toBe(plain.error);
        expect(JSON.stringify(strip(judged.metadata as Record<string, unknown>))).toBe(
          JSON.stringify(strip(plain.metadata as Record<string, unknown>)),
        );
        // Additive only, and inert: nothing recorded without a guard.
        expect(judged.metadata.verdict).toEqual({
          enforced: false,
          groundedOnRequired: false,
          failed: [],
        });
      }
    });
  });

  describe("contract judgment — informational in Task 8 (records, never flips)", () => {
    const CONTRACT: TaskContract = {
      prompt: "Add the numbers",
      tools: [{ kind: "required", name: "add" }],
      success: { type: "regex", pattern: "5" },
    };
    const addSucceeded: RunLedger = [
      {
        kind: "tool-result",
        seq: 0,
        iteration: 0,
        toolName: "add",
        success: true,
        preview: "5",
      },
    ];
    const addFailed: RunLedger = [
      {
        kind: "tool-result",
        seq: 0,
        iteration: 0,
        toolName: "add",
        success: false,
        preview: "boom",
      },
    ];

    it("declared contract + ledger evidence satisfying it ⇒ contractSatisfied: true", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({ ...baseParams, runLedger: addSucceeded }),
          buildRunEnvelope({ taskContract: CONTRACT }),
        ),
      );
      expect(r.metadata.verdict?.contractSatisfied).toBe(true);
      expect(r.metadata.verdict?.enforced).toBe(false);
    });

    it("declared contract + no satisfying evidence ⇒ contractSatisfied: false, still NOT enforced", async () => {
      // THE scope line for Task 8: the contract wither alone stays
      // informational. This run is GROUNDED (the required `add` succeeded), so
      // the guard has no grounding failure to act on — yet the contract's
      // declared output section is missing. `contractSatisfied: false` is
      // recorded and NOTHING flips. Widening enforcement to the contract is a
      // separate, gated decision, not a side effect of recording it.
      const groundedAdd = makeStep("observation", "added the numbers", {
        observationResult: makeObservationResult("add", true, "5"),
      });
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            steps: [groundedAdd],
            runLedger: addSucceeded,
          }),
          buildRunEnvelope({
            taskContract: { ...CONTRACT, outputShape: { mustInclude: ["Appendix Z"] } },
            fabricationGuard: "block",
          }),
        ),
      );
      expect(r.metadata.verdict?.groundedOnRequired).toBe(true);
      expect(r.metadata.verdict?.contractSatisfied).toBe(false);
      expect(r.metadata.verdict?.enforced).toBe(false);
      expect(r.metadata.verdict?.failed).toEqual([]);
      expect(r.status).toBe("completed");
      expect(r.output).toBe(baseParams.output);
    });

    it("a FAILED required-tool call in the ledger ⇒ contractSatisfied: false", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({ ...baseParams, runLedger: addFailed }),
          buildRunEnvelope({ taskContract: CONTRACT }),
        ),
      );
      expect(r.metadata.verdict?.contractSatisfied).toBe(false);
      expect(r.metadata.verdict?.enforced).toBe(false);
    });

    it("no contract declared ⇒ contractSatisfied absent (zero-config: nothing computed)", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(finalizeStrategyResult({ ...baseParams, runLedger: addFailed })),
      );
      expect(r.metadata.verdict?.contractSatisfied).toBeUndefined();
    });
  });

  describe("wrapped invariants must survive the mint (Fix 5)", () => {
    it("HS-106 output/status coherence: empty output + status:'completed' comes back 'failed'", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            output: "",
            status: "completed",
          }),
        ),
      );
      expect(r.status).toBe("failed");
    });

    it("pause-rail forwarding: a pause carried via `pause` surfaces awaitingApprovalFor on metadata", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            output: "Run paused — awaiting human approval.",
            pause: {
              reason: "awaiting-approval",
              output: "Run paused — awaiting human approval.",
              awaitingApprovalFor: { gateId: "g1", toolName: "file-write", args: {} },
            },
          }),
        ),
      );
      const meta = r.metadata as {
        awaitingApprovalFor?: { gateId: string; toolName: string; args: unknown };
      };
      expect(meta.awaitingApprovalFor).toEqual({
        gateId: "g1",
        toolName: "file-write",
        args: {},
      });
    });

    it("pause-rail forwarding: a pause carried via `kernelMeta` surfaces awaitingInteractionFor on metadata", async () => {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({
            ...baseParams,
            output: "Run paused — awaiting user input.",
            kernelMeta: {
              awaitingInteractionFor: {
                interactionId: "i1",
                kind: "form",
                prompt: "Pick one",
                schemaJson: "{}",
              },
            },
          }),
        ),
      );
      const meta = r.metadata as {
        awaitingInteractionFor?: {
          interactionId: string;
          kind: string;
          prompt: string;
          schemaJson: string;
        };
      };
      expect(meta.awaitingInteractionFor).toEqual({
        interactionId: "i1",
        kind: "form",
        prompt: "Pick one",
        schemaJson: "{}",
      });
    });
  });
});

describe("5.3 delegation-laundering join (worst-of over child envelopes)", () => {
  const delegatedStep = (envelopes: NonNullable<ReturnType<typeof makeObservationResult>["childEnvelopes"]>) =>
    makeStep("observation", "child result", {
      observationResult: makeObservationResult("spawn-agent", true, "child done", {
        childEnvelopes: [...envelopes],
      }),
    });

  it("partial child caps a completed parent claim", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          steps: [delegatedStep([{ completionStatus: "partial", budgetTerminalPartial: true }])],
        }),
      ),
    );
    expect(r.status).toBe("partial");
    const meta = r.metadata as { budgetTerminalPartial?: boolean };
    expect(meta.budgetTerminalPartial).toBe(true);
  });

  it("completed children leave a completed parent unchanged", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          steps: [
            delegatedStep([{ completionStatus: "completed" }]),
            delegatedStep([{ completionStatus: "completed" }]),
          ],
        }),
      ),
    );
    expect(r.status).toBe("completed");
    const meta = r.metadata as { budgetTerminalPartial?: boolean };
    expect(meta.budgetTerminalPartial).toBeUndefined();
  });

  it("no delegation observations: join is the identity (no-op)", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          steps: [makeStep("observation", "plain tool", {
            observationResult: makeObservationResult("file-read", true, "contents"),
          })],
        }),
      ),
    );
    expect(r.status).toBe("completed");
  });

  it("abstained parent is never capped by the join", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          status: "completed",
          steps: [delegatedStep([{ completionStatus: "failed" }])],
          extraMetadata: { rawTerminatedBy: "abstained", terminatedBy: "abstained" },
        }),
      ),
    );
    // The give-up arm fires on harness-forced/abstained with no grounded
    // evidence; the join must not downgrade the honest abstention further.
    const meta = r.metadata as { terminatedBy?: string };
    expect(meta.terminatedBy === "abstained" || r.status !== "completed").toBe(true);
  });
});

// ── D9: the strategy delivery mint (no kernel meta + runContract) ───────────
//
// RED-ON-CUT: make `strategyDeliveryDecision` return undefined unconditionally
// and the first three pins fail (verdict / deliverable / verifierVerdict stay
// null, the missing artifact ships `completed`).
describe("D9 — strategy delivery mint (runContract, no kernel meta)", () => {
  const outcomeOf = (r: JudgedReasoningResult): TerminalOutcome =>
    (r.metadata.extensions as { terminalOutcome: TerminalOutcome }).terminalOutcome;
  // A path no test run ever creates, so the disk ground-truth override stays negative.
  const MISSING = "d9-pin-never-written-7f3a.md";
  const planParams = {
    ...baseParams,
    strategy: "plan-execute-reflect" as const,
    output: "I gathered the figures and summarised them.",
    taskId: "d9-task",
  };

  it("missing artifact: verdict refused, deliverable block, status partial, requirement outstanding", async () => {
    const runContract = compileRunContract(`Summarise the figures and write the summary to ${MISSING}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...planParams, delivery: { runContract } })),
    );
    const o = outcomeOf(r);
    expect(o.verdict?.accepted).toBe(false);
    expect(o.deliverable?.outcome).toBe("block");
    expect(o.verifierVerdict?.verified).toBe(false);
    expect(o.verifierVerdict?.failedChecks).toContain(`artifact:./${MISSING}`);
    expect(o.status).toBe("partial");
    expect(o.success).toBe(false);
    expect(o.authority).toBe("gate-verdict");
    expect(r.status).toBe("partial");
    const meta = r.metadata as { outstandingCriteria?: readonly string[] };
    expect(meta.outstandingCriteria).toContain(`artifact:./${MISSING}`);
  });

  it("produced via a successful file-write step: verdict accepted, completed", async () => {
    const runContract = compileRunContract(`Summarise the figures and write the summary to ${MISSING}`);
    const steps = [
      makeStep("action", "write", {
        toolCall: { id: "w1", name: "file-write", arguments: { path: `./${MISSING}`, content: "x" } },
      }),
      makeStep("observation", "written", {
        toolCallId: "w1",
        observationResult: makeObservationResult("file-write", true, "wrote file"),
      }),
    ];
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...planParams, steps, runLedger: ledgerOf(steps), delivery: { runContract } })),
    );
    const o = outcomeOf(r);
    expect(o.verdict?.accepted).toBe(true);
    expect(o.deliverable?.outcome).toBe("pass");
    expect(o.verifierVerdict).toEqual({ verified: true, failedChecks: [] });
    expect(r.status).toBe("completed");
    expect(o.status).toBe("completed");
  });

  it("plain-answer contract (no file conditions): accepted, completed", async () => {
    const runContract = compileRunContract("What is the capital of France?");
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...planParams, output: "Paris.", delivery: { runContract } })),
    );
    const o = outcomeOf(r);
    expect(o.verdict?.accepted).toBe(true);
    expect(o.deliverable?.outcome).toBe("pass");
    expect(r.status).toBe("completed");
    expect(o.success).toBe(true);
  });

  it("strategyDecision is used instead of re-judging", async () => {
    const runContract = compileRunContract("What is the capital of France?");
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...planParams,
          delivery: {
            runContract,
            decision: {
              chosen: "model-final",
              accepted: false,
              why: "strategy gate refused",
              verdictSummary: "refused",
              rejected: [],
              verifier: { verified: false, failedChecks: ["artifact:./x.md"] },
            },
          },
        }),
      ),
    );
    expect(outcomeOf(r).verdict?.accepted).toBe(false);
    expect(r.status).toBe("partial");
  });

  it("fence: an already-failed result is not judged (verdict stays null)", async () => {
    const runContract = compileRunContract(`Write the summary to ${MISSING}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({ ...planParams, status: "failed", error: "provider down", delivery: { runContract } }),
      ),
    );
    expect(outcomeOf(r).verdict).toBeNull();
    expect(r.status).toBe("failed");
  });

  it("fence: a budget-stopped result is not judged (verdict null, budget warning untouched)", async () => {
    const runContract = compileRunContract(`Write the summary to ${MISSING}`);
    const warning = "Token budget exhausted at 9 tokens: remaining plan steps were not launched.";
    for (const extraMetadata of [
      // the budget-honesty marker (plan-execute's strategy-level stop)
      { terminatedBy: "end_turn", budgetTerminalPartial: true, verificationWarning: warning },
      // the raw terminator alone (canonical classifier labels it `budget`)
      { terminatedBy: "end_turn", rawTerminatedBy: "budget-limit:tokens:9/1", verificationWarning: warning },
    ]) {
      const r = await Effect.runPromise(
        provideTestEnvelope(
          finalizeStrategyResult({ ...planParams, status: "partial", delivery: { runContract }, extraMetadata }),
        ),
      );
      expect(outcomeOf(r).verdict).toBeNull();
      const meta = r.metadata as { verificationWarning?: string; outstandingCriteria?: readonly string[] };
      expect(meta.verificationWarning).toBe(warning);
      expect(meta.outstandingCriteria).toBeUndefined();
    }
  });

  it("openStrategyContract compiles from envelope posture + schema writers (plan posture withholds artifacts)", async () => {
    const task = `Write the summary to ${MISSING}`;
    const open = openStrategyContract({
      task,
      taskId: "d9-task",
      toolSchemas: [{ name: "custom-writer" }, { name: "file-write" }],
      toolService: Option.none(),
    });
    const execute = await Effect.runPromise(provideTestEnvelope(open));
    expect(execute.requirements.map((q) => q.id)).toContain(`artifact:./${MISSING}`);
    expect(execute.requirements.map((q) => q.id)).toContain("tool:file-write");
    const plan = await Effect.runPromise(provideTestEnvelope(open, buildRunEnvelope({ posture: "plan" })));
    expect(plan.requirements.map((q) => q.id)).not.toContain(`artifact:./${MISSING}`);
  });

  it("no runContract: the outcome asserts nothing about the verdict (unchanged)", async () => {
    const r = await Effect.runPromise(provideTestEnvelope(finalizeStrategyResult(planParams)));
    const o = outcomeOf(r);
    expect(o.verdict).toBeNull();
    expect(o.deliverable).toBeNull();
    expect(o.verifierVerdict).toBeNull();
    expect(r.status).toBe("completed");
  });

  it("a strategy-SUPPLIED strategyDecision is fenced like a judged one (failed / paused / abstained / budget-stopped)", async () => {
    const runContract = compileRunContract(`Write the summary to ${MISSING}`);
    const strategyDecision = {
      chosen: "model-final" as const,
      accepted: false,
      why: "strategy gate refused",
      verdictSummary: "refused",
      rejected: [],
      verifier: { verified: false, failedChecks: [`artifact:./${MISSING}`] },
    };
    const rows = [
      { status: "failed" as const, error: "provider down" },
      { extraMetadata: { awaitingApprovalFor: { toolName: "file-write" } } },
      { extraMetadata: { terminatedBy: "abstained" } },
      { status: "partial" as const, extraMetadata: { terminatedBy: "end_turn", budgetTerminalPartial: true } },
    ];
    for (const row of rows) {
      const r = await Effect.runPromise(
        provideTestEnvelope(finalizeStrategyResult({ ...planParams, ...row, delivery: { runContract, decision: strategyDecision } })),
      );
      expect(outcomeOf(r).verdict).toBeNull();
      expect(outcomeOf(r).authority).not.toBe("gate-verdict");
    }
  });
});

// D9 follow-up: `met` = deterministic conditions evaluated AND met.
describe("judgeStrategyDelivery — met counts evaluated, met conditions", () => {
  const MISSING = "d9-met-pin-never-written-2b8e.md";
  const contract = compileRunContract(`Summarise the figures and write the summary to ${MISSING}`);
  const wrote = [
    makeStep("action", "write", {
      toolCall: { id: "w1", name: "file-write", arguments: { path: `./${MISSING}`, content: "x" } },
    }),
    makeStep("observation", "written", {
      toolCallId: "w1",
      observationResult: makeObservationResult("file-write", true, "wrote file"),
    }),
  ];

  it("nothing delivered: met 0; delivered: met equals every condition; plain answer: met 0", () => {
    const none = judgeStrategyDelivery(contract, { steps: [], fileExists: () => false });
    expect(none.met).toBe(0);
    expect(none.unmet.length).toBeGreaterThan(0);
    const all = judgeStrategyDelivery(contract, { steps: wrote, fileExists: () => true });
    expect(all.unmet).toHaveLength(0);
    expect(all.met).toBe(none.unmet.length);
    expect(all.met).toBeGreaterThanOrEqual(1);
    expect(all.decision.verdictSummary).toBe(`delivery verified (${all.met}/${all.met} conditions met)`);
    expect(judgeStrategyDelivery(compileRunContract("What is the capital of France?"), { steps: [], output: "Paris." }).met).toBe(0);
  });

  it("a phase-skipped condition is not counted", () => {
    const outputContract = {
      ...contract,
      postConditions: [...(contract.postConditions ?? []), { kind: "OutputContains" as const, pattern: "never-in-output-9d" }],
    };
    const terminal = judgeStrategyDelivery(outputContract, { steps: wrote, fileExists: () => true, output: "" });
    const pre = judgeStrategyDelivery(outputContract, { steps: wrote, fileExists: () => true, output: "" }, { phase: "pre-synthesis" });
    expect(pre.met).toBe(terminal.met);
    expect(terminal.unmet.length).toBe(pre.unmet.length + 1);
  });
});

// D9 follow-up: the status-cap record rides the strategy terminal_decision.
// RED-ON-CUT: drop the `statusCap` spread in strategy-terminal-decision.ts.
describe("terminal_decision carries extraMetadata.statusCap", () => {
  const decisionOf = (extraMetadata: Record<string, unknown>) => {
    const guards: Array<{ guard: string; metadata?: Record<string, unknown> }> = [];
    return Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => { guards.push(e); }));
        yield* provideTestEnvelope(
          finalizeStrategyResult({ ...baseParams, strategy: "plan-execute-reflect", taskId: "cap-td", extraMetadata }),
        );
      }).pipe(Effect.provide(EventBusLive)),
    ).then(() => guards.filter((g) => g.guard === "terminal_decision"));
  };

  it("present => same key on the record; absent or malformed => no key", async () => {
    const statusCap = capStatusUnderVerdict("completed", { completionStatus: "partial" }, { accepted: true, met: 5 }).cap;
    const withCap = await decisionOf({ terminatedBy: "final_answer", statusCap });
    expect(withCap).toHaveLength(1);
    expect(withCap[0]!.metadata?.statusCap).toEqual(statusCap);
    for (const extra of [{ terminatedBy: "final_answer" }, { terminatedBy: "final_answer", statusCap: "waived" }]) {
      const without = await decisionOf(extra);
      expect(without).toHaveLength(1);
      expect(without[0]!.metadata !== undefined && "statusCap" in without[0]!.metadata).toBe(false);
    }
  });
});

describe("Wave N-4c P1 Blocker 3: 0-ok-domain-tool explicit unrecovered failure cannot settle completed", () => {
  const outcomeOf = (r: JudgedReasoningResult): TerminalOutcome =>
    (r.metadata.extensions as { terminalOutcome: TerminalOutcome }).terminalOutcome;

  it("flips a 0-ok-domain-tool explicit failure reply ('The worker failed to retrieve the record...') to status:'failed'", async () => {
    const output = "The worker failed to retrieve the record from the upstream database.";
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          output,
          steps: [],
          runLedger: [],
          extraMetadata: { terminatedBy: "end_turn", rawTerminatedBy: "end_turn" },
        }),
      ),
    );
    expect(r.status).toBe("failed");
    expect(r.output).toBe(output);
    expect(r.error).toContain("0 succeeded domain tool calls");
    const meta = r.metadata as { terminatedBy?: string; rawTerminatedBy?: string };
    expect(meta.terminatedBy).toBe("unrecovered_failure");
    expect(meta.rawTerminatedBy).toBe("unrecovered_failure");
    const o = outcomeOf(r);
    expect(o.status).toBe("failed");
    expect(o.success).toBe(false);
    expect(o.authority).toBe("unrecovered-failure");
    expect(o.terminatedBy).toBe("unrecovered_failure");
  });

  it("flips masked-placeholder output with only meta-tool calls to status:'failed'", async () => {
    const metaLedger: RunLedger = [
      { kind: "tool-invocation", seq: 0, iteration: 1, toolName: "final-answer", toolCallId: "m1" },
      { kind: "tool-result", seq: 1, iteration: 1, toolName: "final-answer", toolCallId: "m1", success: true, preview: "done" },
    ];
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          output: "Summary: [observation masked] — data not yet retrieved.",
          steps: [],
          runLedger: metaLedger,
        }),
      ),
    );
    expect(r.status).toBe("failed");
    expect(outcomeOf(r).success).toBe(false);
    expect(outcomeOf(r).authority).toBe("unrecovered-failure");
  });

  it("leaves status:'completed' untouched when a substantive domain tool succeeded", async () => {
    const okStep = makeStep("observation", "record=42", {
      toolUsed: "file-read",
      observationResult: makeObservationResult("file-read", true, "record=42"),
    });
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          output: "The worker failed to retrieve the record earlier, so I loaded it directly: record=42.",
          steps: [okStep],
          runLedger: ledgerOf([okStep]),
        }),
      ),
    );
    expect(r.status).toBe("completed");
    expect(outcomeOf(r).success).toBe(true);
  });

  it("respects paused, auxiliaryPass, plan posture, and already-abstained fences", async () => {
    const output = "The worker failed to retrieve the record.";

    const aux = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({ ...baseParams, output }),
        buildRunEnvelope({ auxiliaryPass: true }),
      ),
    );
    expect(aux.status).toBe("completed");

    const plan = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({ ...baseParams, output }),
        buildRunEnvelope({ posture: "plan" }),
      ),
    );
    expect(plan.status).toBe("completed");

    const paused = await Effect.runPromise(
      provideTestEnvelope(
        finalizePausedStrategyResult({
          strategy: "reactive",
          steps: [],
          pause: {
            reason: "awaiting-approval",
            output,
            awaitingApprovalFor: { gateId: "g1", toolName: "file-read", args: {} },
          },
          start: 0,
          totalTokens: 0,
          totalCost: 0,
          taskId: "paused-unrecovered-fence",
          requiredTools: [],
          runLedger: [],
          repairCapabilities: { perIteration: true },
        }),
      ),
    );
    expect(paused.status).toBe("completed");
  });

  it("settles failed when 5 web-search calls all failed (0 succeeded) even if the model wrote a final answer (2027-01-02 smoke trace shape)", async () => {
    const failedSteps = Array.from({ length: 5 }, (_, idx) =>
      makeStep("observation", `[Tool error: Web search failed: query ${idx + 1} returned no usable rows]`, {
        toolUsed: "web-search",
        toolCallId: `ws-${idx + 1}`,
        observationResult: makeObservationResult("web-search", false, `Web search failed #${idx + 1}`),
      }),
    );
    const failedLedger: RunLedger = Array.from({ length: 5 }, (_, idx) => [
      { kind: "tool-invocation" as const, seq: idx * 2, iteration: idx + 1, toolName: "web-search", toolCallId: `ws-${idx + 1}` },
      { kind: "tool-result" as const, seq: idx * 2 + 1, iteration: idx + 1, toolName: "web-search", toolCallId: `ws-${idx + 1}`, success: false, preview: "Web search failed" },
    ]).flat();
    const output =
      "Web search functionality is currently unavailable (failed 5 consecutive attempts). I was unable to search for Airbnb listings in Kalamazoo MI.";
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          output,
          steps: failedSteps,
          runLedger: failedLedger,
          extraMetadata: { terminatedBy: "final_answer", rawTerminatedBy: "final_answer" },
        }),
      ),
    );
    expect(r.status).toBe("failed");
    expect(r.error).toContain("5");
    expect(r.error).toContain("0 succeeded");
    expect(outcomeOf(r).status).toBe("failed");
    expect(outcomeOf(r).success).toBe(false);
  });

  it("keeps policy-refused-only tool calls distinct from ordinary all-tools-failed (policy refusal is not overwritten as ordinary failure)", async () => {
    const refusedLedger: RunLedger = [
      { kind: "tool-invocation", seq: 0, iteration: 1, toolName: "file-write", toolCallId: "p1" },
      {
        kind: "tool-result",
        seq: 1,
        iteration: 1,
        toolName: "file-write",
        toolCallId: "p1",
        success: false,
        failureKind: "refused",
        refused: true,
        preview: '[Tool "file-write" was denied by tool policy. Reason: read-only root.]',
      },
    ];
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          output: "I cannot write that file because tool policy denied file-write.",
          steps: [],
          runLedger: refusedLedger,
          extraMetadata: { terminatedBy: "final_answer", rawTerminatedBy: "final_answer" },
        }),
      ),
    );
    expect(r.status).toBe("completed");
  });
});
