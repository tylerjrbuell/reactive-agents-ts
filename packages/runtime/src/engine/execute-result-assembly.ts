/**
 * TaskResult assembly at the engine boundary.
 *
 * Owns: the full `result` literal — output/success/error channels from the
 * verification outcome, the enumerated metadata forwarding table
 * (duration, cost, tokens, strategyUsed, reasoningSteps, scratchpad,
 * receiptToolCalls, runLedger, confidence, verdict, extensions, honesty
 * markers, boundary verdict, cacheHit, trace linkage, run-budget spend), and
 * the awaitingApprovalFor / awaitingInteractionFor / abstention passthroughs.
 *
 * Pure: reads the locals the engine threaded in, mutates nothing. The
 * `_debriefFiber` defineProperty stays with the engine (it needs the fiber
 * local).
 *
 * Moved verbatim from execution-engine.ts (GH #221 W26 decomposition, former
 * "const result: TaskResult & {...} = {...}" literal lines 1441-1635).
 */
import type { Task, TaskResult, TerminatedBy } from "@reactive-agents/core";
import type { RunBudgetMeter } from "@reactive-agents/reasoning";
import type { ExecutionContext } from "../types.js";
import type { AgentDebrief } from "../debrief.js";
import { readRunLedger } from "./run-ledger-scope.js";
import { readSettledRunSplit } from "./run-budget-arm.js";
import { classifyComplexity, type EngineMetadataKey, type ExecutionReasoningMetadata } from "./util.js";
import { exportableSteps } from "./exportable-steps.js";
import { deriveFailureCause } from "./finalize/failure-cause.js";
import { costCompleteField, costCompleteOf } from "./finalize/run-cost.js";
import { deriveAgentOutcome } from "./finalize/derive-outcome.js";
import { isPausedResult } from "./finalize/run-finalize.js";
import type { AgentOutcome } from "../builder/agent-result.js";
import { readStrategySwitchedTo, readStrategySwitches } from "./phases/agent-loop/strategy-switch-capture.js";
import type { VerificationOutcome } from "./finalize/verification-outcome.js";
import {
  attachBoundaryVerifierVerdict,
  type ResultVerificationOutcome,
} from "./finalize/result-verification.js";
import {
  isDispatcherEarlyStopReason,
  isHarnessDeliverableReason,
} from "./finalize/status-authority.js";
import type { TraceLinkage } from "./finalize/trace-linkage.js";
import type { EntropyLogEntry, EvidenceTally, ToolCallEntry } from "./execute-event-collectors.js";

type CtxReasoningResult = NonNullable<ExecutionContext["metadata"]["reasoningResult"]>;
type ReasoningResultLike =
  | (Omit<CtxReasoningResult, "metadata"> & { metadata: CtxReasoningResult["metadata"] & Omit<ExecutionReasoningMetadata, "runLedger"> })
  | undefined;

/**
 * Where each engine metadata key goes. Adding a key to `ENGINE_METADATA_KEYS`
 * fails compilation here until it is classified, so a decoded key cannot be
 * silently dropped before the result.
 */
export const ENGINE_METADATA_DESTINATION = {
  inputTokens: "result", outputTokens: "result", kernelIterations: "engine", strategyFallback: "result",
  planOnly: "result", confidence: "result", llmCalls: "result", terminatedBy: "engine",
  rawTerminatedBy: "engine", selectedStrategy: "engine", harnessAuthoredOutput: "result",
  awaitingApprovalFor: "result", awaitingInteractionFor: "result", abstention: "result",
  outstandingCriteria: "result", budgetTerminalPartial: "result", verificationWarning: "result",
  verdict: "result", extensions: "result", runLedger: "result", scratchpad: "result",
  lastDialectObserved: "engine",
} as const satisfies Record<EngineMetadataKey, "result" | "engine">;

export interface ResultAssemblyDeps {
  readonly task: Task;
  readonly ctx: ExecutionContext;
  readonly rr: ReasoningResultLike;
  readonly verificationOutcome: VerificationOutcome;
  readonly executionDurationMs: number;
  readonly toolCallLog: readonly ToolCallEntry[];
  readonly entropyLog: readonly EntropyLogEntry[];
  readonly terminatedByRaw: TerminatedBy;
  readonly debrief: AgentDebrief | undefined;
  readonly boundaryVerification: ResultVerificationOutcome | undefined;
  readonly traceLinkage: TraceLinkage | null;
  readonly ambientRunMeter: RunBudgetMeter | null;
  /** This run's summed assessment evidence; omitted from the result when nothing was assessed. */
  readonly evidence?: EvidenceTally;
}

export function assembleTaskResult(
  deps: ResultAssemblyDeps,
): TaskResult & {
  format?: string;
  terminatedBy?: string;
  debrief?: AgentDebrief;
  evidenceDelta?: number;
  outcome?: AgentOutcome;
} {
  const {
    task,
    ctx,
    rr,
    verificationOutcome,
    executionDurationMs,
    toolCallLog,
    entropyLog,
    terminatedByRaw,
    debrief,
    boundaryVerification,
    traceLinkage,
    ambientRunMeter,
    evidence,
  } = deps;

  // Prompt/completion split + call count from the run meter (the same source
  // as tokensUsed/cost, settled by settleRunSpend). The split is used only when
  // the meter knows both halves and they are non-zero (in + out > 0). A half
  // the meter does not know (a total-only call) is absent, so no half-split is
  // ever published. Fallback: the strategy's own split, but only when it sums
  // to the meter's tokens. A strategy split that disagrees with tokensUsed is
  // someone else's accounting, so it is dropped rather than published next to
  // a total it does not describe.
  const settledSplit = readSettledRunSplit(ctx.metadata);
  const settledIn = settledSplit?.inputTokens;
  const settledOut = settledSplit?.outputTokens;
  const meterSplit =
    settledIn !== undefined && settledOut !== undefined && settledIn + settledOut > 0
      ? { inputTokens: settledIn, outputTokens: settledOut }
      : undefined;
  const strategyIn = rr?.metadata?.inputTokens;
  const strategyOut = rr?.metadata?.outputTokens;
  const strategySplit =
    typeof strategyIn === "number" &&
    typeof strategyOut === "number" &&
    strategyIn + strategyOut === ctx.tokensUsed
      ? { inputTokens: strategyIn, outputTokens: strategyOut }
      : undefined;
  const inputTokens = (meterSplit ?? strategySplit)?.inputTokens;
  const outputTokens = (meterSplit ?? strategySplit)?.outputTokens;

  // A run paused at an approval gate / pending interaction has not ended: it
  // carries neither an outcome nor a failure cause (its pause rails say why).
  const paused = rr?.metadata !== undefined && isPausedResult(rr.metadata);
  const earlyStopVerifierRejected =
    !paused &&
    isDispatcherEarlyStopReason(ctx.metadata.rawTerminatedBy ?? terminatedByRaw) &&
    boundaryVerification !== undefined &&
    (boundaryVerification.verdict === "reject" || boundaryVerification.verdict === "escalate");
  const harnessDeliverableVerifierRejected =
    !paused &&
    isHarnessDeliverableReason(ctx.metadata.rawTerminatedBy ?? terminatedByRaw) &&
    boundaryVerification !== undefined &&
    (boundaryVerification.verdict === "reject" || boundaryVerification.verdict === "escalate");
  const verifierRejectedOverride = earlyStopVerifierRejected || harnessDeliverableVerifierRejected;
  const effectiveSuccess = verifierRejectedOverride ? false : verificationOutcome.success;
  const effectiveOutput = verifierRejectedOverride ? "" : verificationOutcome.output;
  const effectiveVerificationError = verifierRejectedOverride
    ? (boundaryVerification.warning ??
        verificationOutcome.error ??
        (harnessDeliverableVerifierRejected
          ? "Result verification rejected harness-deliverable run output."
          : "Result verification rejected early-stopped run output."))
    : verificationOutcome.error;

  const result: TaskResult & {
    format?: string;
    terminatedBy?: string;
    debrief?: AgentDebrief;
    evidenceDelta?: number;
    outcome?: AgentOutcome;
  } = {
    taskId: task.id,
    agentId: task.agentId,
    output: effectiveOutput,
    success: effectiveSuccess,
    // AgentResult.outcome, derived ONCE here where the kernel's own status is
    // exact. A paused run has not ended, so it carries none.
    ...(paused
      ? {}
      : {
          outcome: deriveAgentOutcome({
            success: effectiveSuccess,
            terminatedBy: terminatedByRaw,
            ...(typeof rr?.status === "string" ? { kernelStatus: rr.status } : {}),
            output: String(effectiveOutput ?? ""),
          }),
        }),
    // A failed run's error is its cause (verifier block, kernel/provider
    // failure, runtime veto, termination), never its output text. A paused
    // run has not failed, so it carries none.
    ...(!effectiveSuccess && !paused
      ? {
          error: deriveFailureCause({
            ...(effectiveVerificationError !== undefined
              ? { verificationError: effectiveVerificationError }
              : {}),
            ...(rr !== undefined ? { reasoning: rr } : {}),
            markers: ctx.metadata,
            terminatedBy: ctx.metadata.rawTerminatedBy ?? terminatedByRaw,
          }),
        }
      : {}),
    metadata: {
      duration: executionDurationMs,
      cost: ctx.cost,
      tokensUsed: ctx.tokensUsed,
      // GH #126 — `totalTokens` alias mirrors `tokensUsed`
      // for consumers expecting the same name used on
      // AgentCompleted / ReasoningResult / traceStats.
      totalTokens: ctx.tokensUsed,
      // Prompt/completion split: run meter first (see meterSplit
      // above), reasoning strategy's own figures as fallback.
      // Optional — absent when neither source reports a split.
      ...(typeof inputTokens === "number" ? { inputTokens } : {}),
      ...(typeof outputTokens === "number" ? { outputTokens } : {}),
      // Cost completeness from the same settled meter as `cost`: `false`
      // when some call had no known price (`cost` is then a lower bound).
      // Absent = complete. Rides untyped: core ResultMetadata has no field.
      ...costCompleteField(costCompleteOf(settledSplit)),
      // A mid-run kernel switch is invisible on ctx.selectedStrategy (the
      // strategy result names the entry strategy); report the switch target.
      strategyUsed: readStrategySwitchedTo(ctx.metadata) ?? ctx.selectedStrategy,
      ...(() => {
        const switches = readStrategySwitches(ctx.metadata);
        return switches.length > 0 ? { strategySwitches: switches } : {};
      })(),
      // Two counts, two units: `stepsCount` is reasoning steps (thought,
      // action, observation each count); `iterations` is the run's kernel
      // turns (engine/run-kernel-turns.ts). Neither falls back to the other.
      stepsCount: ctx.metadata.stepsCount ?? 0,
      iterations: ctx.iteration,
      // Forward reasoning steps so chat() can access tool results and analysis.
      // Cast needed: reasoningSteps is an internal field not in the public TaskResult type.
      // Exported copy only: inline media bytes in step contentParts are
      // stubbed (exportable-steps.ts) so they never reach SSE, run_events or
      // returned results. In-run readers keep ctx.metadata.reasoningSteps raw.
      ...(ctx.metadata.reasoningSteps ? { reasoningSteps: exportableSteps(ctx.metadata.reasoningSteps) } : {}),
      // Forward the uncompressed tool-result store alongside reasoningSteps
      // so external evidence checks (validateCitations) aren't limited to
      // the lossy compressed step-content preview.
      ...(ctx.metadata.scratchpad ? { scratchpad: ctx.metadata.scratchpad } : {}),
      // Trust receipt (Arc 1 Task 8): forward `{name, ok}` tool-call
      // outcomes collected from ToolCallCompleted events. This is the
      // ONLY grounding source on the minimal/inline loop (which
      // executes tools but produces no reasoningSteps) — without it
      // the receipt falsely grades tool-using minimal runs
      // "ungrounded". Kernel runs carry both; the receipt sites
      // prefer step-derivation and use this as fallback.
      ...(toolCallLog.length > 0
        ? { receiptToolCalls: toolCallLog.map((t) => ({ name: t.toolName, ok: t.success })) }
        : {}),
      // Wave C1 (task 5): forward the strategy's RunLedger so the
      // trust receipt's deriveReceiptToolCalls can re-base its
      // tool-call evidence onto ledger pairs FIRST, ahead of the
      // reasoningSteps/receiptToolCalls fallbacks above. Read from
      // `rr.metadata.runLedger` (task 4 shipped every strategy
      // forwarding it there via `extraMetadata.runLedger`) — NOT
      // `ctx.metadata.reasoningSteps`, which only ever held
      // `result.steps`, never `result.metadata.runLedger`.
      //
      // Wave C.2: prefer the RUN-scoped ledger. `rr` is whichever
      // pass finished LAST, so on a run with a verification retry
      // or a continuation it is an auxiliary pass and forwarding
      // its ledger alone discarded the terminal pass's facts. The
      // run-scoped ledger holds every pass, seq-rebased and
      // provenance-stamped (engine/run-ledger-scope.ts); it falls
      // back to `rr`'s for any path that never seeded it.
      ...(() => {
        const runScoped = readRunLedger(ctx.metadata) ?? rr?.metadata?.runLedger;
        return runScoped && runScoped.length > 0
          ? { runLedger: runScoped }
          : {};
      })(),
      ...(Array.isArray(ctx.metadata.bootstrapActivatedSkills) && ctx.metadata.bootstrapActivatedSkills.length > 0
        ? { bootstrapActivatedSkills: ctx.metadata.bootstrapActivatedSkills }
        : {}),
      ...(rr?.metadata?.confidence !== undefined ? {
        confidence: (rr.metadata.confidence >= 0.7
          ? "high"
          : rr.metadata.confidence >= 0.4
            ? "medium"
            : "low") as "high" | "medium" | "low",
      } : {}),
      // Cross-cutting cascade Task 9: forward the terminal
      // judgment record so trust receipts can read it off
      // TaskResult. Enumerated (consumed by name) like
      // reasoningSteps/receiptToolCalls/runLedger above.
      ...(rr?.metadata?.verdict !== undefined ? { verdict: rr.metadata.verdict } : {}),
      // Cross-cutting cascade Task 9: the typed extension slot.
      // Future strategy-contributed fields ride here — no more
      // per-field enumeration (DEBT-REGISTER §3 row closed).
      // Top-level keys still never pass untyped.
      ...(rr?.metadata?.extensions !== undefined ? { extensions: rr.metadata.extensions } : {}),
      ...(rr?.metadata?.strategyFallback === true ? { strategyFallback: true } : {}),
      // A plan-only run (`agent.plan({ strategy })`) says so: its plan is in `extensions.plan`, nothing else ran.
      ...(rr?.metadata?.planOnly === true ? { planOnly: true } : {}),
      ...(ctx.metadata.budgetExceeded ? { budgetExceeded: true } : {}),
      complexity: ctx.metadata.taskComplexity ?? classifyComplexity(
        ctx.iteration,
        entropyLog.length > 0 ? entropyLog[entropyLog.length - 1] : undefined,
        toolCallLog.length,
        terminatedByRaw,
      ),
      // Run meter's call count (every successful call of the run,
      // delegated children included) — same source as tokensUsed.
      llmCalls: settledSplit?.llmCalls ?? rr?.metadata?.llmCalls ?? ctx.metadata.llmCalls ?? 0,
      // #40 honesty channel: a harness-synthesized completion note
      // is not model prose — say so on the result. Two independent
      // producers: this engine's OWN empty-output branch
      // (ctx.metadata.harnessAuthoredOutput, set above when every
      // declared deliverable landed but the model's final turn was
      // empty) and the KERNEL's own onlyHarnessAuthorshipFailed
      // degrade (runner.ts — the model's turn was NON-empty but the
      // verifier caught it as harness-assembled, e.g. a normalized
      // tool observation standing in for a synthesized answer).
      // Before this fix only the former reached the result — the
      // kernel's own, already-correctly-set flag on
      // rr?.metadata.harnessAuthoredOutput was silently dropped at
      // this exact boundary (found via engine-empty-output-
      // invariant.test.ts, Move 1 merge triage 2026-08-13).
      ...(ctx.metadata.harnessAuthoredOutput === true || rr?.metadata?.harnessAuthoredOutput === true
        ? { harnessAuthoredOutput: true }
        : {}),
      // W5 fold: the envelope honesty markers ride to the user.
      // Before this they were dropped at the normalize boundary
      // (whitelist rebuild), so the cap's evidence never reached
      // AgentResult.metadata on any pass. Envelope-sourced
      // verificationWarning rides FIRST; the engine's own
      // result-boundary warning below keeps authority when both
      // exist (later spread wins).
      ...(rr?.metadata?.outstandingCriteria !== undefined
        ? { outstandingCriteria: rr.metadata.outstandingCriteria }
        : {}),
      ...(rr?.metadata?.budgetTerminalPartial === true
        ? { budgetTerminalPartial: true }
        : {}),
      ...(rr?.metadata?.verificationWarning !== undefined
        ? { verificationWarning: rr.metadata.verificationWarning }
        : {}),
      // Result-boundary verification: the verdict rides to the
      // receipt sites (run() + stream) via metadata, so BOTH
      // paths stamp receipt.verifierVerdict from one source.
      ...(boundaryVerification !== undefined
        ? { verifierVerdict: boundaryVerification.verdict }
        : {}),
      ...(boundaryVerification?.warning !== undefined
        ? { verificationWarning: boundaryVerification.warning }
        : {}),
      // onReject "annotate": the verifier's note rides its own field; the
      // answer in `output` is never edited (owner rule 2026-11-10).
      ...(verificationOutcome.note !== undefined
        ? { verificationNote: verificationOutcome.note }
        : {}),
      // A semantic-cache HIT short-circuits the whole loop: no LLM
      // call, no tool dispatch, no steps, no ledger. The flag was
      // set on ctx by the cache check and read only by cost-track,
      // so the RESULT was indistinguishable from a real run — and
      // the receipt read like one. It rides to both receipt sites
      // now, exactly as the boundary verdict above does.
      ...(ctx.metadata.cacheHit === true
        ? { cacheHit: true }
        : {}),
      // W0.5: run→trace linkage (Lift Protocol plumbing). Enumerated
      // by name like harnessAuthoredOutput above; present ONLY when
      // the trace file was flushed and verified to exist at mint.
      ...(traceLinkage !== null
        ? { runId: traceLinkage.runId, tracePath: traceLinkage.tracePath }
        : {}),
      // W5.4: the live run-meter total (parent calls + folded
      // delegated-child spend). Present ONLY when a budget was
      // armed for this run; absent on un-budgeted runs
      // (wire-or-delete honesty).
      ...(ambientRunMeter !== null
        ? {
            runBudgetSpend: {
              tokens: ambientRunMeter.tokens,
              cost: ambientRunMeter.cost,
              ...costCompleteField(costCompleteOf(ambientRunMeter)),
              ...(typeof ambientRunMeter.inputTokens === "number" ? { inputTokens: ambientRunMeter.inputTokens } : {}),
              ...(typeof ambientRunMeter.outputTokens === "number" ? { outputTokens: ambientRunMeter.outputTokens } : {}),
              ...(typeof ambientRunMeter.llmCalls === "number" ? { llmCalls: ambientRunMeter.llmCalls } : {}),
            },
          }
        : {}),
    },
    completedAt: new Date(),
    format: "text",
    terminatedBy: terminatedByRaw,
    // The run's total new evidence (sum of its AssessmentEmitted deltas).
    ...(evidence !== undefined && evidence.assessed > 0 ? { evidenceDelta: evidence.delta } : {}),
    ...(debrief !== undefined ? { debrief } : {}),
    ...(rr?.metadata?.awaitingApprovalFor !== undefined ? { awaitingApprovalFor: rr.metadata.awaitingApprovalFor } : {}),
    // Agentic-UI interaction rail (Task 10): forward the paused
    // interaction descriptor so ReactiveAgent can surface
    // pendingInteraction + persist. Mirrors awaitingApprovalFor above.
    ...(rr?.metadata?.awaitingInteractionFor !== undefined ? { awaitingInteractionFor: rr.metadata.awaitingInteractionFor } : {}),
    // O3 C1: forward the run-level abstention surface from the
    // strategy result so ReactiveAgent.projectAbstention(r) can
    // populate AgentResult.abstention. Mirrors awaitingApprovalFor
    // above. Only present when terminatedBy === "abstained".
    ...(rr?.metadata?.abstention !== undefined ? { abstention: rr.metadata.abstention } : {}),
  };

  if (
    boundaryVerification !== undefined &&
    (!boundaryVerification.emptyFailure ||
      isDispatcherEarlyStopReason(ctx.metadata.rawTerminatedBy ?? terminatedByRaw) ||
      isHarnessDeliverableReason(ctx.metadata.rawTerminatedBy ?? terminatedByRaw))
  ) {
    attachBoundaryVerifierVerdict(result, {
      verified: boundaryVerification.result.verified,
      failedChecks:
        boundaryVerification.failedChecks ??
        boundaryVerification.result.checks.filter((c) => !c.passed).map((c) => c.name),
      ...(earlyStopVerifierRejected && verificationOutcome.success
        ? { rejectedEarlyStop: true as const }
        : {}),
      ...(harnessDeliverableVerifierRejected && verificationOutcome.success
        ? { rejectedHarnessDeliverable: true as const }
        : {}),
    });
  }

  return result;
}
