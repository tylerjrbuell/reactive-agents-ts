/**
 * Run Finalization block.
 *
 * Owns: AgentCompleted/TaskCompleted event emission (RunPaused instead on a
 * run paused at an approval or interaction gate), the run's final cost
 * (RunCostFinalized + totalCost(), via run-cost.ts), entropy trace attach,
 * token/cost metrics emission, completion event emission, non-live mode
 * console summary.
 *
 * Lifted from execution-engine.ts post-W23-6a-8 (2358-LOC checkpoint).
 */
import { Effect } from "effect";
import type { ExecutionContext, ReactiveAgentsConfig } from "../../types.js";
import type { DeliverableReceipt, Task, TaskResult } from "@reactive-agents/core";
import type { AgentOutcome } from "../../builder/agent-result.js";
import { ObservableLogger } from "@reactive-agents/observability";
import type { RunSummary } from "@reactive-agents/observability";
import { META_TOOLS, emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { EbLike } from "../runtime-context.js";
import {
  attachReconciledOutcome,
  readTerminalOutcome,
  reconcileDeliverablesForOutput,
  type ReconciledOutcome,
} from "./terminal-outcome-read.js";
import {
  DISPATCHER_EARLY_STOP_VERIFIER_REJECT_MARKER,
  foldRuntimeAuthority,
  HARNESS_DELIVERABLE_VERIFIER_REJECT_MARKER,
  isDispatcherEarlyStopReason,
  isHarnessDeliverableReason,
  STRATEGY_RESULT_FAILED_MARKER,
} from "./status-authority.js";
import {
  describeUnrecoveredFailure,
  summarizeLedgerToolOutcomes,
  type KernelVerdict,
  type LedgerToolOutcomeEntryLike,
  type ReasoningStep,
} from "@reactive-agents/reasoning";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";
import {
  kernelIterationArg,
  kernelVerdictArg,
  readBoundaryVerifierVerdict,
} from "./result-verification.js";
import { finalizeRunCost, resultCost } from "./run-cost.js";
import { attachDeclaredCheckContext } from "./derive-checks.js";

export interface RunFinalizeDeps {
  readonly ctx: ExecutionContext;
  readonly task: Task;
  readonly config: ReactiveAgentsConfig;
  readonly eb: EbLike | null;
  /** The assembled result; `outcome` is `AgentResult.outcome` (absent on a paused run). */
  readonly result: TaskResult & { readonly outcome?: AgentOutcome };
  readonly executionStartMs: number;
  readonly entropyLog: readonly { composite: number }[];
  readonly executionSucceeded: boolean;
}

/** The engine-result fields the completion event reads to tell a pause from a terminal run. */
interface CompletionInput {
  readonly success: boolean;
  readonly awaitingApprovalFor?: { readonly toolName: string };
  readonly awaitingInteractionFor?: { readonly kind: string };
}

interface PauseRails {
  readonly awaitingApprovalFor?: unknown;
  readonly awaitingInteractionFor?: unknown;
}

/**
 * True when the run paused at an approval gate or a pending interaction (not
 * terminated). The single "run paused" predicate for the runtime package:
 * completion events, trust-receipt suppression and the semantic-cache guard
 * all read it. Accepts an engine result (`CompletionInput`) or a bare rails
 * record (a reasoning result's metadata); the union keeps TypeScript's
 * weak-type check from rejecting results that do not declare the rails.
 */
export const isPausedResult = (result: CompletionInput | PauseRails): boolean =>
  result.awaitingApprovalFor !== undefined || result.awaitingInteractionFor !== undefined;

/**
 * The run-shape fields `verifyResultBoundary` reads from a strategy result's
 * metadata: the kernel's exact final iteration, and `paused` when the run
 * stopped at an approval gate or a pending interaction (the boundary verifier
 * declines a pause, see `ResultVerificationArgs.paused`).
 */
export const boundaryRunArgs = (
  metadata: (PauseRails & { readonly extensions?: Readonly<Record<string, unknown>> }) | undefined,
): { readonly kernelIteration?: number; readonly kernelVerdict?: KernelVerdict; readonly paused?: true } => ({
  ...kernelIterationArg(metadata),
  ...kernelVerdictArg(metadata),
  ...(metadata !== undefined && isPausedResult(metadata) ? { paused: true as const } : {}),
});

/**
 * The completion log's verb. A run paused at an approval gate or a pending
 * interaction has not failed: it says so (the `success` bit is unchanged).
 */
export const completionVerb = (result: CompletionInput): string => {
  if (result.awaitingApprovalFor !== undefined) {
    return `paused awaiting approval (${result.awaitingApprovalFor.toolName})`;
  }
  if (result.awaitingInteractionFor !== undefined) {
    return `paused awaiting interaction (${result.awaitingInteractionFor.kind})`;
  }
  return result.success ? "completed" : "failed";
};

export type RunPausedGate =
  | { readonly gate: "approval"; readonly toolName: string }
  | { readonly gate: "interaction"; readonly interactionKind: string };

const stringField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
};

/**
 * Which human gate paused the run, read from the pause rails: a tool approval
 * (`awaitingApprovalFor.toolName`) or a pending interaction
 * (`awaitingInteractionFor.kind`). Undefined on a run that did not pause.
 */
export const runPausedGate = (result: CompletionInput | PauseRails): RunPausedGate | undefined => {
  if (result.awaitingApprovalFor !== undefined) {
    return { gate: "approval", toolName: stringField(result.awaitingApprovalFor, "toolName") ?? "unknown" };
  }
  if (result.awaitingInteractionFor !== undefined) {
    return { gate: "interaction", interactionKind: stringField(result.awaitingInteractionFor, "kind") ?? "unknown" };
  }
  return undefined;
};

/**
 * The run's loop count for `totalIterations`: the kernel's own final
 * iteration (`metadata.extensions.kernelIteration`, the same numbering as
 * `ReasoningIterationProgress.iteration`), falling back to the engine
 * counter on paths with no kernel pass. The engine counter tracks reasoning
 * STEPS (thought, action and observation each count), so it overstates loops.
 */
export const runLoopCount = (
  engineIteration: number,
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
): number => kernelIterationArg(metadata).kernelIteration ?? engineIteration;

/**
 * The `AgentCompleted` outcome fields: `runOutcome` (the same value as
 * `AgentResult.outcome`, derived once at result assembly) and the verified
 * `deliverables`, read from the folded `ReconciledOutcome` (never rebuilt).
 * A paused run has not ended, so it carries neither.
 */
export const completedOutcomeFields = (
  result: TaskResult & { readonly outcome?: AgentOutcome },
  reconciledOutcome?: ReconciledOutcome,
): { runOutcome?: AgentOutcome; deliverables?: readonly DeliverableReceipt[] } => {
  if (isPausedResult(result)) return {};
  const deliverables = reconciledOutcome?.deliverables;
  return {
    ...(result.outcome !== undefined ? { runOutcome: result.outcome } : {}),
    ...(deliverables && deliverables.length > 0 ? { deliverables } : {}),
  };
};

export const finalizeRun = (
  deps: RunFinalizeDeps,
): Effect.Effect<void, never> => {
  const { ctx, task, config, eb, result, executionStartMs, entropyLog } = deps;
  // The SHIPPED success bit. The verifier gate (`onReject: "block"`) withholds
  // the answer after `executionSucceeded` was derived, so a blocked run used to
  // publish `AgentCompleted.success: true` / `run-completed.status: "success"`
  // next to `AgentResult.success: false`. Both bits must hold.
  let executionSucceeded = deps.executionSucceeded && result.success;

  const continuedFromFailed = task.metadata?.context?.["continuedFromFailed"] === true;
  let unrecoveredFailureReason: string | undefined;
  if (executionSucceeded && !isPausedResult(result)) {
    const md = result.metadata as Record<string, unknown> | undefined;
    const rawLedger = Array.isArray(md?.runLedger)
      ? (md.runLedger as ReadonlyArray<LedgerToolOutcomeEntryLike>)
      : undefined;
    const reasoningSteps = Array.isArray(md?.reasoningSteps)
      ? (md.reasoningSteps as readonly ReasoningStep[])
      : (ctx.metadata?.reasoningResult?.steps as readonly ReasoningStep[] | undefined);
    const outputText = typeof result.output === "string" ? result.output : undefined;
    unrecoveredFailureReason = describeUnrecoveredFailure({
      output: outputText,
      ledger: rawLedger,
      steps: reasoningSteps,
      priorRunFailed: continuedFromFailed,
    });
    if (unrecoveredFailureReason === undefined && continuedFromFailed) {
      const ledgerSucceeded = summarizeLedgerToolOutcomes(rawLedger).succeeded > 0;
      const stepSucceeded =
        reasoningSteps?.some((s) => {
          if (s.type !== "observation") return false;
          const obs = s.metadata?.observationResult;
          if (obs === undefined || obs.success !== true || obs.notExecuted === true) return false;
          const toolName = obs.toolName;
          return (
            typeof toolName === "string" &&
            toolName.length > 0 &&
            !META_TOOLS.has(toolName) &&
            !DELEGATION_TOOL_NAMES.has(toolName)
          );
        }) ?? false;
      if (!ledgerSucceeded && !stepSucceeded) {
        unrecoveredFailureReason =
          "Continuation from failed prior run executed 0 succeeded domain tool calls";
      }
    }
    if (unrecoveredFailureReason !== undefined) {
      executionSucceeded = false;
      const mutableResult = result as {
        success: boolean;
        error?: string;
        outcome?: AgentOutcome;
      };
      mutableResult.success = false;
      if (!mutableResult.error) {
        mutableResult.error = unrecoveredFailureReason;
      }
      if (mutableResult.outcome !== undefined) {
        mutableResult.outcome = "failed";
      }
    }
  }

  const kernelOutcome = readTerminalOutcome(result.metadata);
  const boundaryVerdict = readBoundaryVerifierVerdict(result);
  const rawMetadataVerdict = (result.metadata as { readonly verifierVerdict?: unknown }).verifierVerdict;
  const hasNonEmptyOutput = String(result.output ?? "").trim().length > 0;
  const earlyStopReason = isDispatcherEarlyStopReason(
    ctx.metadata?.rawTerminatedBy ?? kernelOutcome?.terminatedBy,
  );
  const harnessDeliverableReason = isHarnessDeliverableReason(
    ctx.metadata?.rawTerminatedBy ?? kernelOutcome?.terminatedBy,
  );
  const resolvedBoundaryVerdict =
    boundaryVerdict !== undefined
      ? { verified: boundaryVerdict.verified, failedChecks: boundaryVerdict.failedChecks }
      : typeof rawMetadataVerdict === "string" && (hasNonEmptyOutput || earlyStopReason || harnessDeliverableReason)
        ? {
            verified: rawMetadataVerdict === "pass" || rawMetadataVerdict === "warn",
            failedChecks: [] as readonly string[],
          }
        : undefined;
  const authorityMetadata =
    boundaryVerdict?.rejectedEarlyStop === true ||
    boundaryVerdict?.rejectedHarnessDeliverable === true ||
    unrecoveredFailureReason !== undefined
      ? {
          ...(ctx.metadata ?? {}),
          ...(boundaryVerdict?.rejectedEarlyStop === true
            ? { [DISPATCHER_EARLY_STOP_VERIFIER_REJECT_MARKER]: true }
            : {}),
          ...(boundaryVerdict?.rejectedHarnessDeliverable === true
            ? { [HARNESS_DELIVERABLE_VERIFIER_REJECT_MARKER]: true }
            : {}),
          ...(unrecoveredFailureReason !== undefined
            ? { [STRATEGY_RESULT_FAILED_MARKER]: true }
            : {}),
        }
      : ctx.metadata;
  const foldedOutcome =
    kernelOutcome !== undefined
      ? foldRuntimeAuthority(kernelOutcome, authorityMetadata, executionSucceeded, resolvedBoundaryVerdict)
      : undefined;
  const kernelRawOutput =
    ctx.metadata?.reasoningResult !== undefined ? String(ctx.metadata.reasoningResult.output ?? "") : "";
  const shippedOutput = String(result.output ?? "");
  const reconciledOutcome =
    foldedOutcome !== undefined
      ? reconcileDeliverablesForOutput(foldedOutcome, result.metadata, kernelRawOutput, shippedOutput)
      : undefined;
  if (reconciledOutcome !== undefined && !isPausedResult(result)) {
    attachReconciledOutcome(result, reconciledOutcome);
  }
  if (!isPausedResult(result)) {
    attachDeclaredCheckContext(result, {
      ...(config.requiredTools?.tools && config.requiredTools.tools.length > 0
        ? { requiredTools: config.requiredTools.tools }
        : {}),
      ...(config.taskContract !== undefined ? { taskContract: config.taskContract } : {}),
    });
  }

  return Effect.gen(function* () {
    // Phase 0.2: Lifecycle completion events (aligned with TaskResult.success).
    // A run paused at an approval gate / pending interaction has not ended, so
    // it publishes no terminal event: `AgentCompleted{success:false}` made every
    // bus consumer record a waiting run as failed (2026-11-11, Cortex run
    // 01M74NXE). Its pause is on the result (`status` + pending rails); the
    // resumed run publishes the terminal events when it actually ends.
    if (eb && !isPausedResult(result)) {
      // Raw termination reason from ctx.metadata.rawTerminatedBy (preserved
      // before the kernel→reasoning-result narrowing to closed TerminatedBy
      // 5-value enum). Falls back to ctx.metadata.terminatedBy when the raw
      // channel isn't populated (legacy paths). Carries the dynamic
      // killswitch reason (e.g. "budget-limit:tokens:1000/512") OR the
      // enumerable TerminateReason value for kernel-driven termination.
      const terminationReason = ctx.metadata?.rawTerminatedBy ?? ctx.metadata?.terminatedBy;

      // Final deliverable onto the completion event (replay-rail W-C). The
      // trace bridge maps this to `run-completed.output`, which is what
      // replay's diffTraces() compares against — without it the recorded
      // trace's output side was structurally blind. Capped at 64KB so a
      // pathological deliverable cannot bloat the event bus or trace file.
      const RUN_OUTPUT_CAP = 64 * 1024;
      const finalOutput = typeof result.output === "string" ? result.output : undefined;
      const outputTruncated = finalOutput !== undefined && finalOutput.length > RUN_OUTPUT_CAP;
      const signalTally = result.metadata?.extensions?.signalTally as
        | {
            opened: number
            rendered: number
            remediated: number
            ignored: number
            contradicted: number
            ambiguous: number
            unobserved: number
          }
        | undefined;

      // B8-T3b: carry the delegation-tree correlation from the task metadata so
      // this run's run-completed trace event is grouped under its rootRunId.
      const rc = task.metadata?.context?.["runContext"] as
        | { runId?: string; rootRunId?: string; parentRunId?: string; depth?: number }
        | undefined;
      yield* eb.publish({
        _tag: "AgentCompleted",
        taskId: ctx.taskId,
        agentId: config.agentId,
        success: executionSucceeded,
        totalIterations: runLoopCount(ctx.iteration, result.metadata as { extensions?: Readonly<Record<string, unknown>> }),
        totalTokens: ctx.tokensUsed,
        durationMs: Date.now() - executionStartMs,
        ...(!executionSucceeded && result.error ? { error: result.error } : {}),
        ...(terminationReason ? { terminationReason } : {}),
        // Answer spend from the settled run meter, with its completeness
        // (`false` = some call had no known price; the debrief call is on
        // the run's RunCostFinalized, not here).
        ...(typeof result.metadata?.cost === "number"
          ? { totalCostUsd: result.metadata.cost, costComplete: resultCost(result.metadata).complete }
          : {}),
        ...(rc?.runId ? { runId: rc.runId } : {}),
        ...(rc?.rootRunId ? { rootRunId: rc.rootRunId } : {}),
        ...(rc?.parentRunId ? { parentRunId: rc.parentRunId } : {}),
        ...(typeof rc?.depth === "number" ? { depth: rc.depth } : {}),
        ...(finalOutput !== undefined
          ? {
              output: outputTruncated ? finalOutput.slice(0, RUN_OUTPUT_CAP) : finalOutput,
              ...(outputTruncated ? { outputTruncated: true } : {}),
            }
          : {}),
        ...(signalTally !== undefined ? { signals: signalTally } : {}),
        ...(reconciledOutcome !== undefined ? { outcome: reconciledOutcome } : {}),
        ...completedOutcomeFields(result, reconciledOutcome),
      }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/run-finalize.ts:agent-completed-event", tag: errorTag(err) })));
      yield* eb.publish({
        _tag: "TaskCompleted",
        taskId: task.id,
        success: executionSucceeded,
        ...(config.defaultModel ? { modelId: String(config.defaultModel) } : {}),
      }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/run-finalize.ts:task-completed-event", tag: errorTag(err) })));
    }

    // A paused run publishes `RunPaused` instead: the segment's own end
    // marker, so traces record `run-paused` and readers do not take the
    // waiting run as incomplete or failed. The resumed segment publishes the
    // terminal events when the run actually ends.
    const pausedGate = runPausedGate(result);
    if (eb && pausedGate !== undefined) {
      const rc = task.metadata?.context?.["runContext"] as
        | { rootRunId?: string; parentRunId?: string; depth?: number }
        | undefined;
      yield* eb.publish({
        _tag: "RunPaused",
        taskId: ctx.taskId,
        agentId: config.agentId,
        ...pausedGate,
        iteration: runLoopCount(ctx.iteration, result.metadata as { extensions?: Readonly<Record<string, unknown>> }),
        durationMs: Date.now() - executionStartMs,
        timestamp: Date.now(),
        ...(rc?.rootRunId ? { rootRunId: rc.rootRunId } : {}),
        ...(rc?.parentRunId ? { parentRunId: rc.parentRunId } : {}),
        ...(typeof rc?.depth === "number" ? { depth: rc.depth } : {}),
      }).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/run-finalize.ts:run-paused-event", tag: errorTag(err) })));
    }

    // The run's final billed cost: RunCostFinalized (once, after the debrief
    // call settles when one runs) + the value result.totalCost() resolves to.
    // A paused run has not ended: the value is attached, nothing published.
    const costRc = task.metadata?.context?.["runContext"] as { runId?: string } | undefined;
    yield* finalizeRunCost({
      result,
      eb: isPausedResult(result) ? null : eb,
      ids: { taskId: ctx.taskId, agentId: config.agentId, ...(costRc?.runId ? { runId: costRc.runId } : {}) },
    });

    if (entropyLog.length > 0) {
      (result.metadata as Record<string, unknown>).entropyTrace = entropyLog;
    }

    yield* Effect.serviceOption(ObservableLogger).pipe(
      Effect.tap((loggerOpt) => {
        if (loggerOpt._tag === "Some") {
          return Effect.all([
            loggerOpt.value.emit({
              _tag: "metric",
              name: "tokens_used",
              value: result.metadata.tokensUsed ?? 0,
              unit: "tokens",
              timestamp: new Date(),
            }),
            loggerOpt.value.emit({
              _tag: "metric",
              name: "cost_usd",
              value: result.metadata.cost ?? 0,
              unit: "usd",
              timestamp: new Date(),
            }),
          ], { concurrency: "unbounded" }).pipe(Effect.asVoid);
        }
        return Effect.void;
      }),
      Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/run-finalize.ts:token-cost-metrics", tag: errorTag(err) })),
    );

    const executionDuration = Date.now() - executionStartMs;
    yield* Effect.serviceOption(ObservableLogger).pipe(
      Effect.tap((loggerOpt) => {
        if (loggerOpt._tag === "Some") {
          return loggerOpt.value.emit({
            _tag: "completion",
            success: result.success === true,
            ...(isPausedResult(result) ? { paused: true } : {}),
            summary: `Task ${completionVerb(result)} in ${(executionDuration / 1000).toFixed(1)}s with ${result.metadata.tokensUsed} tokens`,
            timestamp: new Date(),
          });
        }
        return Effect.void;
      }),
      Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/run-finalize.ts:completion-event", tag: errorTag(err) })),
    );

    const loggerConfig = config.logging ?? { live: true };
    if (!loggerConfig.live) {
      yield* Effect.serviceOption(ObservableLogger).pipe(
        Effect.tap((loggerOpt) => {
          if (loggerOpt._tag === "Some") {
            return loggerOpt.value.flush().pipe(
              Effect.tap((summary: RunSummary) =>
                Effect.gen(function* () {
                  console.log("\n═══ Run Summary ═══");
                  console.log(`Status:   ${summary.status}`);
                  console.log(`Duration: ${(summary.duration / 1000).toFixed(1)}s`);
                  console.log(`Tokens:   ${summary.totalTokens}`);
                  if (summary.warnings.length > 0) {
                    console.log(`Warnings: ${summary.warnings.length}`);
                  }
                  if (summary.errors.length > 0) {
                    console.log(`Errors: ${summary.errors.length}`);
                  }
                }),
              ),
            );
          }
          return Effect.void;
        }),
        Effect.catchAll((err) => emitErrorSwallowed({ site: "runtime/src/engine/finalize/run-finalize.ts:non-live-console-summary", tag: errorTag(err) })),
      );
    }
  });
};
