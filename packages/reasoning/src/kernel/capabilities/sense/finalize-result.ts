// packages/reasoning/src/kernel/capabilities/sense/finalize-result.ts
//
// The ONLY mint of a JudgedReasoningResult (cascade design §4.2).
//
// "Un-bypassable" is a compiler fact, not a grep-gate promise: the brand
// symbol is module-private, so every strategy exit — early returns, catch
// paths, pause paths — must cross this function or fail to typecheck once
// StrategyFn requires JudgedReasoningResult (Task 5).
//
// Judgment was INERT in Task 3 (computed + recorded, enforced:false). Task 8
// makes it BITE — but only for a wither the user opted into:
//
//   fabricationGuard: "block" + a failed grounding verdict
//     ⇒ status → "failed", output → "" (the harness never writes the
//       answer, owner decision 2026-11-10), error → the abstention sentinel +
//       the failed-check list, verdict.enforced → true.
//   fabricationGuard: "warn"  ⇒ record only, never flip.
//   nothing configured        ⇒ enforced:false, result byte-identical.
//
// The zero-config invariant is the load-bearing property: `envelope.policy`
// fields are read RAW here, never through `resolveFabricationGuardMode` (whose
// default is "block"). An unconfigured run must not acquire a guard by way of
// the mint.
import { Effect } from "effect";
import {
  deliverableToContent,
  sentinelDeliverable,
  type RunPosture,
  type TaskContract,
} from "@reactive-agents/core";
import type { ReasoningResult } from "../../../types/index.js";
import { entriesOfKind, executedToolResults, type RunLedger } from "../../ledger/run-ledger.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import { compileRunContract, type RunContract } from "../../contract/run-contract.js";
import { judgeStrategyDelivery } from "../verify/strategy-delivery.js";
import type { DeliverableDecision } from "../../loop/runner-helpers/deliverable-decision.js";
import { isInputRead, isSideEffectLanded, isTargetWritten, writtenPathSatisfies, type PostCondition } from "../verify/post-conditions.js";
import { buildStrategyResult } from "./step-utils.js";
import { hasSuccessfulRequiredToolCall } from "../../loop/runner-helpers/grounded-terminal.js";
import { toolEvidence } from "../verify/requirement-state.js";
import {
  describeEmptyFailure,
  shouldSynthesizeAbstention,
  withAttemptSummary,
} from "./abstention-synthesis.js";
import { decideGiveUpGate, looksLikeSuccessClaim } from "./give-up-answer.js";
import {
  capStatusToEnvelope,
  honestEnvelopeMetadata,
  joinEnvelopes,
  readStatusCap,
  type CompletionEnvelope,
} from "../../state/completion-envelope.js";
import { deliverableDecisionEnvelope, deriveTerminalOutcome, userStopEnvelope, type TerminalOutcome, type TerminalOutcomeMeta } from "../../state/terminal-outcome.js";
import { terminalReceiptFacts } from "../../state/terminal-receipt-facts.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { judgeActionGroundingAtTerminal } from "./action-grounding-gate.js";
import {
  ANSWER_ACCEPTED_MARKER,
  deriveTerminalAuthority,
  STRATEGY_ACCEPTED_AUTHORITY,
  STRATEGY_ERROR_TERMINATOR,
} from "../../state/terminal-authority.js";
import { isUserStopReason } from "../../loop/terminate-reason.js";
import { emitStrategyTerminalDecision } from "./strategy-terminal-decision.js";
import { looksLikeHarnessInternalText } from "../verify/harness-internal-text.js";
import { filterEffectiveRequiredTools, isExcusedUpstreamRequiredTool } from "../../loop/upstream-tool-fallback.js";
import type { KernelMeta } from "../../state/kernel-state.js";

declare const Judged: unique symbol;
export type JudgedReasoningResult = ReasoningResult & { readonly [Judged]: true };

/**
 * The honest abstention text. Never output (owner decision 2026-11-10): an
 * ENFORCED (failed) run carries it as the cause on `error` with an empty
 * output, and it is the fallback cause of an empty abstention.
 *
 * Deliberately NOT a hand-written string: it is the canonical rendering of the
 * `no_substantive_output` sentinel, whose exact text is pinned in
 * `packages/core/tests/contracts/deliverable.test.ts`. Both abstention sentinels
 * used to fall through to "Task complete." — a run that honestly could not
 * ground an answer told the user it had succeeded. Reusing the renderer here
 * means the enforcement path can never re-open that gap.
 */
const ENFORCED_ABSTENTION_OUTPUT: string = deliverableToContent(
  sentinelDeliverable("no_substantive_output"),
);

/**
 * Is a compiled contract condition satisfied by the run LEDGER?
 *
 * Ledger-only and pure, mirroring `verify()`'s DBC (no fs, no LLM) but reading
 * the append-only fact store rather than re-scanning `steps[]`: at the terminal
 * the ledger is the run's evidence of record.
 */
function conditionMetByLedger(
  condition: PostCondition,
  ledger: RunLedger,
  output: string,
): boolean {
  switch (condition.kind) {
    case "ToolCalled":
      return executedToolResults(ledger).some(
        (e) => e.success === true && e.toolName === condition.tool,
      );
    case "ArtifactProduced":
      return entriesOfKind(ledger, "artifact").some((e) =>
        writtenPathSatisfies(e.path, condition.path),
      );
    case "OutputContains":
      return output.includes(condition.pattern);
    case "SideEffectLanded":
      return isSideEffectLanded([], ledger);
    case "InputRead":
      return isInputRead(condition.entity, [], ledger);
    case "TargetWritten":
      return isTargetWritten(condition.entity, [], ledger);
  }
}

/**
 * The required-tool set the grounding verdict judges against.
 *
 * The strategy's own declaration wins. When it carries NONE, the declared
 * `TaskContract`'s `required` tools stand in — the same cascade law the rest of
 * this design rests on: a strategy cannot drop what it never carries.
 * `direct` is the concrete case (`DirectInput` deliberately has no
 * `requiredTools`, so it hard-codes `[]` at the mint); without this fallback a
 * user who declared `.withContract({tools:[{kind:"required",…}]})` AND
 * `.withFabricationGuard("block")` would get enforcement on plan-execute and
 * silence on direct, purely because of an input-interface omission.
 *
 * Zero-config is untouched: with no `.withContract()` this returns exactly what
 * the strategy passed.
 */
function requiredToolsForJudgment(
  declared: readonly string[],
  taskContract: TaskContract | undefined,
): readonly string[] {
  if (declared.length > 0) return declared;
  return (taskContract?.tools ?? [])
    .filter((t) => t.kind === "required" && typeof t.name === "string" && t.name.length > 0)
    .map((t) => t.name);
}

/**
 * Judge the declared TaskContract against the run's ledger evidence.
 *
 * Only the DETERMINISTIC side is judged — the contract's `postConditions` floor.
 * The `answer` requirement (acceptance `self-critique`) carries no condition and
 * is therefore not judged here; a checker/judge tier owns it.
 *
 * INFORMATIONAL in Task 8: the result lands on `verdict.contractSatisfied` and
 * nothing else. It is deliberately NOT pushed onto `failed`, because `failed`
 * is the enforcement basis under `fabricationGuard: "block"` and the contract
 * wither must not acquire flip authority as a side effect of being recorded.
 */
function judgeContractSatisfied(
  taskContract: TaskContract,
  requiredTools: readonly string[],
  ledger: RunLedger,
  output: unknown,
  posture?: RunPosture,
  currentTurnText?: string,
): boolean {
  // Defensive read: `prompt` is declared `string` and every PRODUCTION producer
  // does supply it — the reachable partial-contract sources are test fixtures
  // that only compile because `packages/reasoning/tsconfig.json` excludes
  // `tests/**` from typecheck. The guard stays anyway: `compileRunContract`
  // regexes the prose, so an absent prompt would throw INSIDE the terminal mint
  // — the one place in the codebase that must never fail a run it is merely
  // judging — and the mint is also reachable from untyped JSON round-trips of a
  // persisted envelope. Cost is one `typeof`; blast radius is a crashed run.
  const prompt = typeof taskContract.prompt === "string" ? taskContract.prompt : "";
  const compiled = compileRunContract(prompt, {
    ...(requiredTools.length > 0 ? { requiredTools } : {}),
    taskContract,
    ...(posture !== undefined ? { posture } : {}),
    ...(currentTurnText !== undefined && prompt.includes(currentTurnText) ? { currentTurnText } : {}),
  });
  const outputText = typeof output === "string" ? output : "";
  return compiled.postConditions.every((c) => conditionMetByLedger(c, ledger, outputText));
}

/**
 * The terminal metadata an ENFORCED abstention must carry.
 *
 * The enforced re-mint spreads `...params`, so the pre-enforcement
 * `extraMetadata.terminatedBy` survived it: a run flipped to `status:"failed"`
 * still reported `terminatedBy: "final_answer"`, which
 * `resolveGoalAchieved` (`runtime/src/builder/helpers.ts`) maps to `true` and
 * `local-learning.ts` counts as a non-failure. An honest abstention would have
 * surfaced downstream as an achieved goal.
 *
 * `"abstained"` is the existing legal `TerminatedBy` literal for exactly this
 * terminal ("agent honestly declined — could not ground an answer"), and it is
 * the value `deriveGoalAchieved` maps to `false`. `rawTerminatedBy` — the open
 * string channel — is overridden only when the relayed metadata actually
 * carried one, so nothing is invented on results that never had it.
 *
 * Non-enforced results never reach here: the caller passes `params.extraMetadata`
 * through untouched.
 */
function enforcedTerminalMetadata(
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...extra,
    terminatedBy: "abstained",
    ...(extra?.rawTerminatedBy !== undefined ? { rawTerminatedBy: "abstained" } : {}),
  };
}

/**
 * 5.1 — the CONTRACT-COVERAGE envelope (the deterministic EVIDENCE net at the
 * terminal mint).
 *
 * `envelopeFromKernelState` carries `outstandingCriteria` from the assessment's
 * outstanding+blocked partition — but that partition includes the
 * non-deterministic `answer` (self-critique) floor, which is ALWAYS outstanding
 * (assess() cannot verify it). Capping on the raw partition would degrade every
 * run to `partial`, so this arm keys on the DETERMINISTIC requirements only: a
 * requirement with a `spec.condition` that the run's evidence left unmet. Those
 * are exactly the S1/S3 false-success shapes (artifacts/tools never produced
 * while the run claimed success).
 *
 * When the assessment is present it is authoritative (it already partitions
 * every iteration); otherwise the condition is checked directly against the
 * ledger/output. Reuses the envelope law — no new scorer.
 */
function contractCoverageEnvelope(
  meta: KernelMeta | undefined,
  ledger: RunLedger,
  output: string,
  steps?: BuildParams["steps"],
  taskContract?: TaskContract,
): CompletionEnvelope {
  const contract = meta?.runContract;
  if (!contract) return { completionStatus: "completed" };
  const assessment = meta?.assessment;
  const evidence = toolEvidence(ledger);
  const outstandingSet = new Set<string>([
    ...(assessment?.requirements.outstanding ?? []),
    ...(assessment?.requirements.blocked ?? []),
  ]);
  const detOutstanding = contract.requirements
    .filter((r) => {
      if (r.spec.condition === undefined) return false; // answer floor: not deterministic
      // Ledger-verified satisfaction EXEMPTS from the cap. `assess()` cannot
      // mark an OutputContains (`output:*`) requirement satisfied — it hard-
      // falses that shape — so it is ALWAYS in the assessment's `outstanding`
      // partition even when the answer contains the section. The ledger path
      // (`conditionMetByLedger`) is authoritative there, so the cap intersects
      // with it rather than trusting the partition alone.
      if (conditionMetByLedger(r.spec.condition, ledger, output)) return false;
      if (r.spec.condition.kind === "ToolCalled" && isExcusedUpstreamRequiredTool(r.spec.condition.tool, { steps, ledger, evidence, runContract: contract, taskContract })) return false;
      if (assessment !== undefined) return outstandingSet.has(r.id);
      return true;
    })
    .map((r) => r.id);
  return detOutstanding.length > 0
    ? {
        completionStatus: "partial",
        outstandingCriteria: detOutstanding,
        verificationWarning: `contract requirements outstanding: ${detOutstanding.join(", ")}`,
      }
    : { completionStatus: "completed" };
}

/** Repair capabilities a strategy actually has (`perIteration: false` ⇒ verdict `repairGaps`). */
export interface RepairCapabilities {
  readonly perIteration: boolean;
}

/**
 * D9: the delivery judgment of a strategy WITHOUT a top-level kernel pass. With
 * no `kernelMeta`, the mint judges delivery against `runContract`
 * (`judgeStrategyDelivery`) unless the strategy's own exit-gate `decision` is
 * given, so the outcome carries a non-null verdict. Ignored with `kernelMeta`.
 */
export interface StrategyDelivery {
  readonly runContract: RunContract;
  readonly decision?: DeliverableDecision;
}

/**
 * The facts every strategy terminal is judged on, as ONE required input. The
 * strategy-run substrate (strategies/substrate/strategy-run.ts) holds all of
 * them for every run and is the only builder; strategies reach them only
 * through `StrategyRunSpec` and `StrategyEnd`.
 */
export interface StrategyTerminalInput {
  /** Run/task id; a strategy-owned terminal records its `terminal_decision` under it. */
  readonly taskId: string;
  /** Required tools for the grounding verdict (`[]` defers to the TaskContract). */
  readonly requiredTools: readonly string[];
  /** The run ledger: the one tool-evidence source and the contract-vs-evidence record. */
  readonly runLedger: RunLedger;
  readonly repairCapabilities: RepairCapabilities;
  /**
   * Whether any kernel pass of the run offered the model a domain tool.
   * `false` = none did, so the run had nothing to ground on and the give-up
   * gate's zero-evidence arm skips it. Absent = unknown (the arm applies).
   */
  readonly toolsVisible?: boolean;
  /** Present only on a judged strategy-computed terminal (no kernel meta). */
  readonly delivery?: StrategyDelivery;
}

/**
 * D9 mint arm: the delivery decision for a strategy without kernel meta, or
 * undefined when the arm does not apply. Fenced: kernel-meta results, paused,
 * abstained, budget-stopped and already-failed results are not judged (their
 * claim is already honest or not yet final; a budget stop carries its own
 * honest-partial label, as in terminate.ts).
 */
function strategyDeliveryDecision(
  params: Pick<StrategyTerminalInput, "delivery" | "runLedger"> & {
    readonly kernelMeta?: KernelMeta;
    readonly steps: BuildParams["steps"];
  },
  fence: {
    readonly paused: boolean;
    readonly abstained: boolean;
    readonly budgetStopped: boolean;
    readonly status: string;
  },
  output: string,
): DeliverableDecision | undefined {
  if (params.kernelMeta !== undefined || params.delivery === undefined) return undefined;
  if (fence.paused || fence.abstained || fence.budgetStopped || fence.status === "failed") return undefined;
  if (params.delivery.decision !== undefined) return params.delivery.decision;
  return judgeStrategyDelivery(params.delivery.runContract, {
    steps: params.steps,
    output,
    ledger: params.runLedger,
  }).decision;
}

/** Coverage envelope of a refused strategy decision: partial + its failed checks (contract requirement ids). */
function strategyDecisionCoverage(decision: DeliverableDecision | undefined): CompletionEnvelope {
  const failed = decision?.verifier?.failedChecks ?? [];
  if (decision === undefined || decision.accepted || failed.length === 0) return { completionStatus: "completed" };
  return {
    completionStatus: "partial",
    outstandingCriteria: [...failed],
    verificationWarning: `contract requirements outstanding: ${failed.join(", ")}`,
  };
}

type BuildParams = Parameters<typeof buildStrategyResult>[0];

/**
 * The unmet items of a kernel run the exit gate ended `failed` as a handoff
 * (the model never answered): its last gate record's `outstanding` list. A
 * handoff that shipped the model's draft carries the same list on its refused
 * `deliverableDecision` (read in `deriveTerminalOutcome`); a failed one has no
 * deliverable, so the step record is the source. Empty for every other run.
 */
function failedHandoffItems(
  kernelMeta: KernelMeta | undefined,
  status: string,
  steps: BuildParams["steps"],
): readonly string[] {
  if (kernelMeta === undefined || status !== "failed") return [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const record = steps[i]!.metadata?.exitGate;
    if (record !== undefined) return record.gateDecision === "handoff" ? record.outstanding : [];
  }
  return [];
}

/**
 * Shared terminal funnel for every strategy: builds the strategy result, runs
 * the terminal judgment (fabrication guard, required tools, delivery
 * decision) under the run envelope, and emits the terminal decision.
 *
 * @internal Shared substrate plumbing. Strategies call it; it is not a
 * consumer API and may change without notice.
 */
export function finalizeStrategyResult(
  params: BuildParams & StrategyTerminalInput,
): Effect.Effect<JudgedReasoningResult, never, RunEnvelope> {
  return Effect.gen(function* () {
    const envelope = yield* RunEnvelope;
    const base = buildStrategyResult(params);

    // RAW read — no `resolveFabricationGuardMode` here. That resolver defaults
    // to "block" (and consults RA_FABRICATION_GUARD), which is correct for the
    // in-loop verifier check but would silently arm the terminal on every
    // zero-config run.
    const guard = envelope.policy.fabricationGuard;

    const requiredTools = requiredToolsForJudgment(
      params.requiredTools,
      envelope.policy.taskContract,
    );

    const failed: string[] = [];
    let groundedOnRequired: boolean | undefined;
    if (requiredTools.length > 0) {
      const evidence = toolEvidence(params.runLedger);
      const effectiveRequired = filterEffectiveRequiredTools(requiredTools, { steps: params.steps, ledger: params.runLedger, evidence, runContract: params.kernelMeta?.runContract, taskContract: envelope.policy.taskContract });
      groundedOnRequired = hasSuccessfulRequiredToolCall(evidence, effectiveRequired);
      // `"off"` is an explicit opt-OUT, not "configured". Recording under it
      // was inert while the flip required `=== "block"`, but `failed` IS the
      // enforcement basis now — leaving it would put an opt-out one predicate
      // edit away from enforcing. The union is closed
      // (`FabricationGuardMode = "off" | "warn" | "block"`), so naming the two
      // recording modes keeps this exhaustive by construction.
      if (!groundedOnRequired && (guard === "warn" || guard === "block")) {
        failed.push("grounding-on-required");
      }
    }

    const contractSatisfied =
      envelope.policy.taskContract !== undefined
        ? judgeContractSatisfied(
            envelope.policy.taskContract,
            requiredTools,
            params.runLedger,
            base.output,
            envelope.rails.posture,
            envelope.rails.currentTurnText,
          )
        : undefined;

    const repairGaps = params.repairCapabilities.perIteration ? undefined : ["per-iteration"];

    // ── Enforcement (the only behavior change in the cascade) ────────────────
    //
    // Four fences, each one a case a naive `guard === "block" && !grounded`
    // would get wrong:
    //
    //  1. PAUSED runs. A HITL/interaction pause has by construction not yet
    //     called the required tool. Flipping it would turn every approval gate
    //     under `.withFabricationGuard("block")` into a failed run and drop the
    //     resume rails (the fe5dc93b defect class, from the other direction).
    //  2. ALREADY-FAILED runs. The result is already honest; overwriting its
    //     output/error would destroy the real provider cause and buy nothing.
    //  3. `failed` empty. Covers "no wither configured" (nothing is ever pushed
    //     without a guard) AND "no requiredTools declared" (nothing to ground
    //     against) in one condition, so both stay untouched by construction.
    //  4. AUXILIARY passes (`envelope.policy.auxiliaryPass`). A pass whose
    //     grounding evidence lives in a SIBLING pass — the verification THINK
    //     retry (`availableTools: []`, so it cannot call a tool at all) and the
    //     post-think continuation passes — is a fragment of a run, not its
    //     terminal. Judging it as a terminal flips a correct, tool-grounded
    //     answer to the abstention sentinel: the run reports an honest-sounding
    //     "I could not ground an answer" for a run that did (review C1). The
    //     verdict is still computed and recorded (`auxiliaryPass: true` names
    //     WHY it did not bite); only the flip is fenced. Enforcement on genuine
    //     terminal passes is untouched — no strategy can set this flag, only the
    //     two builders that construct a fragment.
    //
    // Fence 1 reads the BUILT result, not `params`. A caller can carry the
    // pause descriptors through `extraMetadata` alone, passing neither
    // `params.pause` nor `params.kernelMeta`; reading only those flipped such a
    // paused run under `.withFabricationGuard("block")` to `status:"failed"`
    // with the abstention sentinel replacing the pause message (the fe5dc93b
    // defect class). `buildStrategyResult` merges `extraMetadata` AND
    // `pauseRailMetadata(pause ?? kernelMeta)` into `metadata`, so one read of
    // the built metadata covers every route and cannot be dropped by a future
    // relay path. `params.pause` stays in the disjunction because a
    // `KernelPause` may legitimately carry neither descriptor.
    // `metadata` is statically the closed `ReasoningMetadata` struct; the pause
    // rails ride the runtime object, so read them off a Record view (the same
    // narrowing `adaptive.ts` and `execution-engine.ts` use).
    const baseMetadata = base.metadata as Record<string, unknown>;
    const paused =
      params.pause !== undefined ||
      baseMetadata.awaitingApprovalFor !== undefined ||
      baseMetadata.awaitingInteractionFor !== undefined;
    const auxiliary = envelope.policy.auxiliaryPass === true;
    // Action grounding (opt-in, action-grounding-gate.ts): an action task with no
    // successful action, or a failed declared verify command, enforces like the
    // guard below. Fenced exactly like it, plus an already-abstained run.
    const action = yield* judgeActionGroundingAtTerminal({
      harness: envelope.harness,
      task: envelope.policy.actionTask,
      currentTurnText: envelope.rails.currentTurnText,
      output: typeof base.output === "string" ? base.output : "",
      steps: params.steps,
      ledger: params.runLedger,
      toolsVisible: params.toolsVisible,
      fenced: paused || auxiliary || base.status === "failed" || base.status === "abstained",
      taskId: params.taskId,
    });
    if (action.failure !== undefined) failed.push("action-grounding");
    const enforced =
      ((guard === "block" && failed.length > 0) || action.failure !== undefined) &&
      !paused &&
      !auxiliary &&
      base.status !== "failed";

    const verdict = {
      enforced,
      ...(groundedOnRequired !== undefined ? { groundedOnRequired } : {}),
      ...(contractSatisfied !== undefined ? { contractSatisfied } : {}),
      failed,
      ...(auxiliary ? { auxiliaryPass: true } : {}),
      ...(repairGaps ? { repairGaps } : {}),
      // W5.2 — cite the completion-judgment entry when the Phase-D shadow fired
      // (ledger-side plumbing; the verdict is NOT inverted on it).
      ...(typeof params.kernelMeta?.completionJudgmentRef === "string"
        ? { judgmentRef: params.kernelMeta.completionJudgmentRef }
        : {}),
    };

    // Re-mint through `buildStrategyResult` rather than patching `base`, so the
    // enforced result picks up the SAME derivations every other result gets
    // (output sanitation, the HS-106 output/status coherence guard, the
    // status-derived confidence, the pause-rail forwarding). Patching would
    // have left `confidence: 0.8` on a failed run.
    // Owner decision 2026-11-10: the harness never writes the answer. The
    // enforced run's output is EMPTY; the abstention text is its cause on
    // `error`, followed by the failed checks.
    // The arms' metadata, carried through every later re-mint (coverage,
    // delegation) so a cap never reverts the enforced terminal.
    const armExtraMetadata = enforced ? enforcedTerminalMetadata(params.extraMetadata) : params.extraMetadata;
    const finalBase = enforced
      ? buildStrategyResult({
          ...params,
          output: "",
          status: "failed",
          error: `${ENFORCED_ABSTENTION_OUTPUT} Failed checks: ${failed.join(", ")}.${action.failure !== undefined ? ` ${action.failure}` : ""}`,
          extraMetadata: armExtraMetadata,
        })
      : base;

    // GH #206: an empty failed run names its cause.
    //
    // A run that stopped after effort (iteration/tool budget exhausted, or its
    // terminal was rejected) with no verified output keeps that output EMPTY
    // (owner decision 2026-11-10: the harness never writes the answer; until
    // then this arm wrote the budget sentence into `output`). The deterministic
    // cause and what was attempted ride `result.error`, the run's own error
    // first; status stays `failed`. Infra faults (llm_error/kernel_error) keep
    // their real provider cause untouched. Fires ONLY on empty output, so every
    // path that already produced an answer is byte-identical; the enforced arm
    // above already carries its cause.
    //
    // `terminatedBy` source order: the RAW kernel meta wins (it distinguishes
    // `kernel_error` from `max_iterations`, which the narrowed public enum
    // collapses), falling back to the strategy-forwarded public value.
    const metaTerminatedBy = params.extraMetadata?.["terminatedBy"];
    const metaRawTerminal = params.extraMetadata?.["rawTerminatedBy"];
    const rawTerminatedBy =
      typeof params.kernelMeta?.terminatedBy === "string"
        ? params.kernelMeta.terminatedBy
        : typeof metaTerminatedBy === "string"
          ? metaTerminatedBy
          : undefined;
    const rawTerminal =
      typeof params.kernelMeta?.terminatedBy === "string"
        ? params.kernelMeta.terminatedBy
        : typeof metaRawTerminal === "string"
          ? metaRawTerminal
          : undefined;
    const stopReason = rawTerminal ?? rawTerminatedBy;
    const outputEmpty =
      finalBase.output == null ||
      (typeof finalBase.output === "string" && finalBase.output.trim().length === 0);
    const emptyUserStop = !enforced && outputEmpty && isUserStopReason(stopReason);
    const resolved = emptyUserStop
      ? buildStrategyResult({ ...params, output: "Stopped by user.", status: "partial" })
      : !enforced &&
          finalBase.status === "failed" &&
          outputEmpty &&
          shouldSynthesizeAbstention(stopReason)
        ? buildStrategyResult({
            ...params,
            output: "",
            status: "failed",
            error: describeEmptyFailure(params.steps, { terminatedBy: stopReason, error: params.error }),
          })
        : finalBase;

    // Give-up / fabrication honesty gate: a result whose output is a give-up /
    // incapability statement OR whose terminal is HARNESS-FORCED, with nothing
    // grounded behind it, is not a success. `resolveCompletionStatus` maps any
    // non-failed `done` state to `completed`, and the terminal verifier's
    // give-up check requires unused available tools (so a zero-tool run never
    // trips it), together these let a loop_graceful / exhaustion give-up ship as
    // `success:true`. Downgrade to the honest `abstained` terminal (the engine
    // maps terminatedBy:"abstained" to success:false), keeping the model's own
    // explanation as the output.
    //
    // Fence W4-live: NOT-failed (completed OR partial). The engine treats
    // `partial` + substantive output as success (`execution-engine.ts`), so a
    // harness-forced terminal that leaves the kernel `thinking` (e.g. the RI
    // dispatcher early-stop) mints a `partial` result — and fencing to
    // `completed` left that route unguarded. A harness-forced terminal with ZERO
    // grounded evidence is not a success under EITHER status. Failed/abstained/
    // paused results stay byte-identical (failed excluded here; abstained by the
    // rawTerminatedBy guard; paused terminals are never harness-forced), and a
    // run that DID gather data is never downgraded.
    const resolvedText = typeof resolved.output === "string" ? resolved.output : "";
    // The decision (no-tools and plan-posture fences included) lives in
    // `decideGiveUpGate`; this mint only applies it.
    const { fires: gateFires, giveUpArm } = decideGiveUpGate({
      text: resolvedText,
      settled: resolved.status === "failed" || rawTerminatedBy === "abstained",
      rawTerminal,
      steps: params.steps,
      toolsVisible: params.toolsVisible,
      requiredToolCount: requiredTools.length,
      posture: envelope.rails.posture,
      task: envelope.rails.currentTurnText ?? envelope.policy.actionTask,
    });
    // (b) content-scrub: on the HARNESS-FORCED arm, ungrounded prose that CLAIMS
    // the task/action was completed (a fabricated success claim, e.g.
    // "successfully sent … 🚀") would ship the lie on an abstained verdict, so it
    // is dropped. A neutral substantive answer (not a success claim) and the
    // give-up-phrasing arm keep the model's own prose.
    const scrubOutput = gateFires && !giveUpArm && looksLikeSuccessClaim(resolvedText);
    // Harness-authored internal text (strategy-switch handoff parroted by a small
    // model) is never a deliverable, on ANY terminal — abstained included, which
    // the gates above deliberately leave alone.
    const parrotsHarnessText = looksLikeHarnessInternalText(resolvedText);
    // Owner decision 2026-11-10: the harness never writes the answer. A dropped
    // output ships EMPTY; the abstention text, naming why, is the cause on
    // `error` (the attempt summary is added at the end of the mint).
    // The dropped text is not the abstention reason either (it would resurface
    // the fabricated claim on `result.abstention`); the drop detail is.
    const dropDetail = parrotsHarnessText
      ? "the model's answer repeated harness-internal text"
      : scrubOutput
        ? "the answer claimed success with no grounded evidence behind it"
        : undefined;
    const dropOutput = dropDetail !== undefined;
    const dropCause = dropOutput
      ? deliverableToContent(sentinelDeliverable("no_substantive_output", dropDetail))
      : undefined;
    const gated = gateFires || parrotsHarnessText
      ? buildStrategyResult({
          ...params,
          output: dropOutput ? "" : resolvedText,
          ...(dropCause !== undefined ? { error: dropCause } : {}),
          extraMetadata: {
            ...params.extraMetadata,
            terminatedBy: "abstained",
            ...(params.extraMetadata?.["rawTerminatedBy"] !== undefined
              ? { rawTerminatedBy: "abstained" }
              : {}),
            abstention: { reason: dropDetail ?? resolvedText, missing: [] as string[] },
          },
        })
      : resolved;

    // ── 5.1 contract-coverage arm (the deterministic EVIDENCE net) ────────────
    // Composes AFTER the give-up gate: the give-up gate is the phrasing/harness
    // net (→ abstained); this is the evidence net — a run whose DETERMINISTIC
    // contract requirements are still unmet cannot claim `completed`; the claim
    // is capped at `partial` via the envelope law (capStatusToEnvelope), reusing
    // the existing worst-of join rather than a new scorer. An abstention is not
    // capped (its claim is already honest).
    // Plan 8 K1: a deliverable the terminal gate REFUSED joins the coverage
    // envelope (partial + `answer` outstanding), so the engine's outstanding-
    // criteria veto sees the same verdict the gate recorded. No refusal ⇒ the
    // decision envelope is a clean `completed` and the join is the identity.
    // An abstention is never capped. Agree with the gate boolean (a run the gate
    // just flipped) AND a run that was ALREADY abstained before the gate.
    const abstained = gateFires || parrotsHarnessText || rawTerminatedBy === "abstained";
    // D9: a strategy with no kernel meta but a run contract is judged here
    // (same envelope law as K1). No contract => undefined => identity.
    // Budget stop: the same fence terminate.ts applies to `budget_terminal`.
    // The run's budget-honesty marker or a terminator the canonical authority
    // classifier labels `budget` (budget_terminal / budget_exceeded / budget-limit:*).
    const budgetStopped =
      params.extraMetadata?.["budgetTerminalPartial"] === true ||
      (stopReason !== undefined && deriveTerminalAuthority({ terminatedBy: stopReason }) === "budget");
    // A person's stop request: the answer so far ships as an honest partial
    // (user-stop envelope below); the strategy's own delivery judgment is moot.
    const userStopped = !abstained && !paused && isUserStopReason(stopReason);
    const strategyDecision = strategyDeliveryDecision(
      params,
      { paused, abstained, budgetStopped: budgetStopped || userStopped, status: gated.status },
      typeof gated.output === "string" ? gated.output : "",
    );
    const decisionEnvelope = deliverableDecisionEnvelope(
      params.kernelMeta ?? (strategyDecision !== undefined ? { deliverableDecision: strategyDecision } : undefined),
    );
    const decisionRefused = decisionEnvelope.outstandingCriteria !== undefined;
    const coverage = joinEnvelopes([
      contractCoverageEnvelope(params.kernelMeta, params.runLedger, resolvedText, params.steps, envelope.policy.taskContract),
      decisionEnvelope,
      strategyDecisionCoverage(strategyDecision),
      userStopped ? userStopEnvelope(stopReason) : { completionStatus: "completed" },
    ]);
    const cappedStatus = abstained ? gated.status : capStatusToEnvelope(gated.status, coverage);
    const finalResult =
      cappedStatus === gated.status && !((decisionRefused || userStopped) && !abstained)
        ? gated
        : buildStrategyResult({
            ...params,
            output: gated.output,
            status: cappedStatus,
            // Keep the earlier arms' cause (GH #206 / fabrication guard): a
            // user stop must not fall back to the generic sentence.
            error: gated.error ?? params.error,
            extraMetadata: { ...armExtraMetadata, ...honestEnvelopeMetadata(coverage) },
          });

    // ── 5.3 delegation-laundering arm (worst-of join over child envelopes) ──
    // A partial child caps a completed parent claim — same envelope law as the
    // coverage arm, one ordering, no new scorer. Child envelopes ride the
    // delegation-tool observations (stamped by the executors, extracted in
    // act/tool-execution.ts), never the display text. Abstentions are never
    // capped (same fence as coverage). No delegation observations ⇒ the join
    // is the identity (`joinEnvelopes([])` is completed) and this arm is a
    // no-op by construction.
    const childEnvelopes: CompletionEnvelope[] = [];
    for (const step of params.steps) {
      const stamped = step.metadata?.observationResult?.childEnvelopes;
      if (!stamped) continue;
      for (const e of stamped) {
        childEnvelopes.push({
          completionStatus: e.completionStatus,
          ...(e.harnessAuthoredOutput !== undefined
            ? { harnessAuthoredOutput: e.harnessAuthoredOutput }
            : {}),
          ...(e.budgetTerminalPartial !== undefined
            ? { budgetTerminalPartial: e.budgetTerminalPartial }
            : {}),
          ...(e.verificationWarning !== undefined ? { verificationWarning: e.verificationWarning } : {}),
        });
      }
    }
    const delegation = joinEnvelopes(childEnvelopes);
    const delegationCappedStatus = abstained ? finalResult.status : capStatusToEnvelope(finalResult.status, delegation);
    const delegationResult =
      delegationCappedStatus === finalResult.status
        ? finalResult
        : buildStrategyResult({
            ...params,
            output: finalResult.output,
            status: delegationCappedStatus,
            error: finalResult.error ?? params.error,
            // Recompute the envelope metadata from BOTH arms: extraMetadata
            // carries only strategy-declared fields, so the coverage arm's
            // fields (already merged into finalResult.metadata) are re-derived
            // here rather than spread wholesale (which would also drag stale
            // duration/cost/confidence over the fresh values). Warnings
            // CONCATENATE (review fix): two arms firing must not drop each
            // other's reason — the receipt names every unmet requirement.
            extraMetadata: {
              ...armExtraMetadata,
              ...honestEnvelopeMetadata(coverage),
              ...honestEnvelopeMetadata(delegation),
              ...(coverage.verificationWarning !== undefined &&
              delegation.verificationWarning !== undefined &&
              coverage.verificationWarning !== delegation.verificationWarning
                ? {
                    verificationWarning: `${coverage.verificationWarning}; ${delegation.verificationWarning}`,
                  }
                : {}),
            },
          });

    // Plan 8 K1: the ONE reconciled outcome rides the result envelope as
    // `metadata.extensions.terminalOutcome` (every strategy result path; see below).
    // A strategy that forwards its sub-kernel envelope (`honestEnvelopeMetadata`)
    // puts `outstandingCriteria` on the result, where the runtime success veto
    // reads it. Record the same ids on the outcome so the veto is never silent.
    const forwarded = params.extraMetadata?.["outstandingCriteria"];
    const forwardedOutstanding = Array.isArray(forwarded)
      ? forwarded.filter((x): x is string => typeof x === "string")
      : [];
    // Which finalization arm (if any) overrode the kernel-minted status — the
    // `authority` the outcome records. Later arms win, mirroring the cap order.
    const authorityArm =
      delegationCappedStatus !== finalResult.status
        ? "delegation-cap"
        : abstained
          ? (gateFires || parrotsHarnessText ? "give-up-gate" : undefined)
          : decisionRefused
            ? "gate-verdict"
            : userStopped
              ? "user-stop"
              : cappedStatus !== gated.status
              ? "contract-coverage"
              : enforced
                ? (action.failure !== undefined ? "action-grounding" : "fabrication-guard")
                // A failed strategy body set the status, not the passes' outstanding
                // criteria (they stay on the outcome): authority `strategy-error`.
                : params.extraMetadata?.["rawTerminatedBy"] === STRATEGY_ERROR_TERMINATOR
                  ? undefined
                  : forwardedOutstanding.length > 0
                    ? "envelope-outstanding"
                    : undefined;
    // Criteria that kept the claim from `completed`: contract-coverage + delegation
    // outstanding ids (`deriveTerminalOutcome` adds the verifier's failed checks
    // when the gate refused the deliverable).
    const outstanding = [
      ...new Set([
        ...(coverage.outstandingCriteria ?? []),
        ...(delegation.outstandingCriteria ?? []),
        ...forwardedOutstanding,
        ...failedHandoffItems(params.kernelMeta, delegationResult.status, params.steps),
      ]),
    ];
    // Every strategy result path mints an outcome. A kernel pass supplies the
    // full meta (verdict/ledger facts). A strategy with no kernel meta supplies
    // its raw terminator, plus (D9) a delivery decision when it passed a
    // runContract (plan-execute, single-analysis, blueprint, code-action): the
    // verdict is then real. Unjudged paths (adaptive relay, ToT no-leaf, pauses)
    // assert nothing about the verdict (null). The `answer` requirement stays
    // null on every kernel-meta-less path (no requirement ledger entries).
    const rawFromExtra = params.extraMetadata?.["rawTerminatedBy"] ?? params.extraMetadata?.["terminatedBy"];
    // D9: a judged strategy terminal carries its delivery decision, so the
    // outcome's verdict / deliverable / verifierVerdict are non-null.
    const outcomeMeta: TerminalOutcomeMeta = params.kernelMeta ?? {
      ...(typeof rawFromExtra === "string" ? { terminatedBy: rawFromExtra } : {}),
      ...(strategyDecision !== undefined ? { deliverableDecision: strategyDecision } : {}),
    };
    // The strategy's own acceptance of its answer (answer-acceptance.ts) decided
    // the run, not the answering pass's terminator: it names the authority when
    // no finalization arm moved the status, and the strategy records the run's
    // terminal decision (the pass's own record was for the pass).
    const strategyAccepted = !abstained && typeof params.extraMetadata?.[ANSWER_ACCEPTED_MARKER] === "string";
    const outcomeArm = authorityArm ?? (strategyAccepted ? STRATEGY_ACCEPTED_AUTHORITY : undefined);
    const terminalOutcome: TerminalOutcome = {
      ...deriveTerminalOutcome({
        status: abstained ? "abstained" : delegationResult.status,
        meta: outcomeMeta,
        ledger: params.kernelMeta === undefined ? undefined : params.runLedger,
        outstanding,
        ...(outcomeArm !== undefined ? { arm: outcomeArm } : {}),
      }),
      // Receipt facts, graded against the contract the pass ran with and the shipped output.
      ...terminalReceiptFacts({
        ledger: params.runLedger,
        steps: params.steps,
        output: String(delegationResult.output ?? ""),
        contract: params.kernelMeta?.runContract ?? params.delivery?.runContract,
      }),
    };
    // Diagnostic (no behavior): `terminal_decision` (runner, pre-finalization)
    // and this final status come from one record; when a finalization arm moved
    // the status, or the two labels disagree on done-vs-failed, say who did it.
    // A `done` decision that ends ABSTAINED (a failure label downstream) is
    // disclosed too (reason `abstention`).
    const td = params.kernelMeta?.terminalDecision;
    if (td !== undefined) {
      const kernelOk = td.status === "done";
      const finalOk =
        terminalOutcome.status === "completed" ||
        terminalOutcome.status === "abstained" ||
        (userStopped && terminalOutcome.status === "partial");
      const abstainedRun = terminalOutcome.status === "abstained" && kernelOk;
      if (authorityArm !== undefined || kernelOk !== finalOk || abstainedRun) {
        yield* emitGuardFired({
          taskId: td.taskId,
          iteration: td.iteration,
          guard: "terminal_status_override",
          outcome: "warn",
          reason: authorityArm ?? (abstainedRun ? "abstention" : "label-disagreement"),
          metadata: {
            terminalDecisionStatus: td.status,
            terminalDecisionAuthority: td.authority,
            ...(td.finalStatus !== undefined ? { terminalDecisionFinalStatus: td.finalStatus } : {}),
            kernelMintedStatus: base.status,
            finalStatus: terminalOutcome.status,
            authority: terminalOutcome.authority,
            labelsDisagree: kernelOk !== finalOk,
            // An abstained run is a failure label downstream although the kernel
            // minted `done` (labelsDisagree keeps its done-vs-failed meaning).
            abstained: terminalOutcome.status === "abstained",
            outstanding: terminalOutcome.outstanding,
            deliverable: terminalOutcome.deliverable,
            verifierVerdict: terminalOutcome.verifierVerdict,
          },
        });
      }
    }
    // Strategy-owned terminal (no kernel pass recorded one, or the strategy's
    // acceptance answered past the pass that did): record it here.
    if ((td === undefined || strategyAccepted) && params.pause === undefined) {
      // The strategy's status-cap record (capStatusUnderVerdict) says WHY its
      // claim was or was not capped; absent => the record is unchanged.
      const statusCap = readStatusCap(params.extraMetadata?.["statusCap"]);
      yield* emitStrategyTerminalDecision({
        taskId: params.taskId,
        iteration: params.steps.filter((st) => st.type === "thought").length,
        outcome: terminalOutcome,
        ...(statusCap !== undefined ? { statusCap } : {}),
      });
    }
    // One shape for every empty-output failure and abstention: its cause plus
    // what was attempted, whichever arm (or the kernel) wrote the cause. The
    // kernel's own causes (a verifier rejection, a guard stop, an abstention)
    // reach here without the attempt summary. Infra faults keep their provider
    // cause verbatim (same fence as the GH #206 arm).
    const finalOutputEmpty =
      delegationResult.output == null ||
      (typeof delegationResult.output === "string" && delegationResult.output.trim().length === 0);
    const finalCause =
      finalOutputEmpty &&
      (delegationResult.status === "failed" || abstained) &&
      shouldSynthesizeAbstention(stopReason)
        ? withAttemptSummary(delegationResult.error ?? ENFORCED_ABSTENTION_OUTPUT, params.steps)
        : undefined;
    const judged: ReasoningResult = {
      ...delegationResult,
      ...(finalCause !== undefined ? { error: finalCause } : {}),
      metadata: {
        ...delegationResult.metadata,
        verdict,
        // `extensions` is the one namespaced slot the engine forwards verbatim
        // onto TaskResult.metadata.extensions (no engine edit needed).
        // `kernelIteration`: the EXACT final iteration of the last kernel pass
        // (the `terminal_decision` iteration), so the runtime stamps its
        // boundary verdict with it instead of approximating from step counts.
        // Absent on strategies with no kernel pass (no kernel meta).
        extensions: {
          ...delegationResult.metadata.extensions,
          terminalOutcome,
          ...(td !== undefined ? { kernelIteration: td.iteration } : {}),
        },
      },
    };
    // The single sanctioned brand cast in the codebase (module-private symbol).
    return judged as JudgedReasoningResult;
  });
}

/**
 * Terminal mint for a strategy whose kernel pass PAUSED (approval gate or
 * `request_user_input`).
 *
 * Every multi-pass strategy needs the identical shape here — the pause sentinel
 * as output, the descriptor forwarded, `terminatedBy` naming the pause — so it
 * lives in one place rather than being re-derived (and re-forgotten) per
 * strategy. Callers pass whatever they have accumulated so far; the run stops
 * here and resumes from the durable checkpoint, not from this result.
 *
 * Cascade Task 4: this used to be `pausedStrategyResult` in `step-utils.ts`,
 * returning a plain `ReasoningResult` straight out of `buildStrategyResult`.
 * Wrapping it ONCE here — rather than expanding the pause shape at each of its
 * five call sites — keeps the pause terminal a single derivation site AND
 * routes it through the mint, so a paused exit is judged like any other.
 */
export function finalizePausedStrategyResult(
  params: {
    readonly strategy: BuildParams["strategy"];
    readonly steps: BuildParams["steps"];
    readonly pause: NonNullable<BuildParams["pause"]>;
    /** Date.now() captured at strategy start */
    readonly start: number;
    readonly totalTokens: number;
    readonly totalInputTokens?: number;
    readonly totalOutputTokens?: number;
    readonly totalCost: number;
    /** Strategy-specific metadata to keep alongside the pause rails. */
    readonly extraMetadata?: Record<string, unknown>;
  } & Omit<StrategyTerminalInput, "delivery">,
): Effect.Effect<JudgedReasoningResult, never, RunEnvelope> {
  // A pause records no terminal_decision (the run resumes), so taskId is inert here.
  const { pause, extraMetadata, ...terminal } = params;
  return finalizeStrategyResult({
    ...terminal,
    // The kernel's pause sentinel (`Run paused — awaiting human approval.`),
    // non-empty on every pause, so the output/status coherence guard in
    // buildStrategyResult cannot downgrade this to "failed".
    output: pause.output,
    // A pause is a clean terminal, exactly as the reactive path reports it
    // (kernel `status: "done"`, nothing shipped unverified).
    status: "completed",
    pause,
    extraMetadata: {
      ...extraMetadata,
      // The pause reason rides the raw open-string channel; the closed enum
      // stays `end_turn` so `goalAchieved` is honestly unknown rather than
      // claiming a final answer for a run that has not finished.
      terminatedBy: "end_turn" as const,
      rawTerminatedBy: pause.reason,
    },
  });
}

// NOTE: there is deliberately no test-only brand escape hatch here. An earlier
// draft exported `__unsafeBrandJudgedForTest`; it ended up with zero call sites
// (fixtures that need a judged result call the mint, which is cheap and pure),
// so all it offered was a supported way to forge one — the exact bypass the
// brand exists to prevent. If a fixture ever seems to need it, call
// `finalizeStrategyResult` under `provideTestEnvelope` instead.
