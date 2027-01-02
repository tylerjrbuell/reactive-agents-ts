/**
 * finalize-result.ts — the single terminal mint for JudgedReasoningResult.
 *
 * Enforces ONLY explicit contract checks (opt-in fabricationGuard on declared
 * requiredTools, explicit verifyCommand / opt-in actionGrounding, explicit
 * deterministic contract coverage, and child delegation envelope joins).
 * Heuristic prose gates (`looksLikeSuccessClaim`, give-up re-minting) and
 * split-brain `terminal_status_override` warnings are removed.
 */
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
import {
  isInputRead,
  isSideEffectLanded,
  isTargetWritten,
  writtenPathSatisfies,
  type PostCondition,
} from "../verify/post-conditions.js";
import { buildStrategyResult } from "./step-utils.js";
import { hasSuccessfulRequiredToolCall } from "../../loop/runner-helpers/grounded-terminal.js";
import { toolEvidence } from "../verify/requirement-state.js";
import {
  describeEmptyFailure,
  shouldSynthesizeAbstention,
  withAttemptSummary,
} from "./abstention-synthesis.js";
import { decideGiveUpGate } from "./give-up-answer.js";
import {
  capStatusToEnvelope,
  honestEnvelopeMetadata,
  joinEnvelopes,
  readStatusCap,
  type CompletionEnvelope,
} from "../../state/completion-envelope.js";
import {
  deliverableDecisionEnvelope,
  deriveTerminalOutcome,
  userStopEnvelope,
  type TerminalOutcome,
  type TerminalOutcomeMeta,
} from "../../state/terminal-outcome.js";
import { terminalReceiptFacts } from "../../state/terminal-receipt-facts.js";
import { judgeActionGroundingAtTerminal } from "./action-grounding-gate.js";
import {
  ANSWER_ACCEPTED_MARKER,
  deriveTerminalAuthority,
  STRATEGY_ACCEPTED_AUTHORITY,
  STRATEGY_ERROR_TERMINATOR,
} from "../../state/terminal-authority.js";
import { isUserStopReason } from "../../loop/terminate-reason.js";
import { emitStrategyTerminalDecision } from "./strategy-terminal-decision.js";
import { filterEffectiveRequiredTools, isExcusedUpstreamRequiredTool } from "../../loop/upstream-tool-fallback.js";
import { describeUnrecoveredFailure } from "../verify/policy-refused.js";
import type { KernelMeta } from "../../state/kernel-state.js";

declare const Judged: unique symbol;
export type JudgedReasoningResult = ReasoningResult & { readonly [Judged]: true };

const ENFORCED_ABSTENTION_OUTPUT: string = deliverableToContent(
  sentinelDeliverable("no_substantive_output"),
);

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

function requiredToolsForJudgment(
  declared: readonly string[],
  taskContract: TaskContract | undefined,
): readonly string[] {
  if (declared.length > 0) return declared;
  return (taskContract?.tools ?? [])
    .filter((t) => t.kind === "required" && typeof t.name === "string" && t.name.length > 0)
    .map((t) => t.name);
}

function judgeContractSatisfied(
  taskContract: TaskContract,
  requiredTools: readonly string[],
  ledger: RunLedger,
  output: unknown,
  posture?: RunPosture,
  currentTurnText?: string,
): boolean {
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

function enforcedTerminalMetadata(
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...extra,
    terminatedBy: "abstained",
    ...(extra?.rawTerminatedBy !== undefined ? { rawTerminatedBy: "abstained" } : {}),
  };
}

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
      if (r.spec.condition === undefined) return false;
      if (conditionMetByLedger(r.spec.condition, ledger, output)) return false;
      if (
        r.spec.condition.kind === "ToolCalled" &&
        isExcusedUpstreamRequiredTool(r.spec.condition.tool, {
          steps,
          ledger,
          evidence,
          runContract: contract,
          taskContract,
        })
      ) {
        return false;
      }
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

export interface RepairCapabilities {
  readonly perIteration: boolean;
}

export interface StrategyDelivery {
  readonly runContract: RunContract;
  readonly decision?: DeliverableDecision;
}

export interface StrategyTerminalInput {
  readonly taskId: string;
  readonly requiredTools: readonly string[];
  readonly runLedger: RunLedger;
  readonly repairCapabilities: RepairCapabilities;
  readonly toolsVisible?: boolean;
  readonly delivery?: StrategyDelivery;
}

type BuildParams = Parameters<typeof buildStrategyResult>[0];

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

function strategyDecisionCoverage(decision: DeliverableDecision | undefined): CompletionEnvelope {
  const failed = decision?.verifier?.failedChecks ?? [];
  if (decision === undefined || decision.accepted || failed.length === 0) return { completionStatus: "completed" };
  return {
    completionStatus: "partial",
    outstandingCriteria: [...failed],
    verificationWarning: `contract requirements outstanding: ${failed.join(", ")}`,
  };
}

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
 * explicit-contract terminal checks under RunEnvelope, attaches receipt facts,
 * and emits the strategy terminal decision when no kernel pass recorded one.
 *
 * @internal Shared substrate plumbing.
 */
export function finalizeStrategyResult(
  params: BuildParams & StrategyTerminalInput,
): Effect.Effect<JudgedReasoningResult, never, RunEnvelope> {
  return Effect.gen(function* () {
    const envelope = yield* RunEnvelope;
    const base = buildStrategyResult(params);
    const guard = envelope.policy.fabricationGuard;
    const requiredTools = requiredToolsForJudgment(params.requiredTools, envelope.policy.taskContract);

    const failed: string[] = [];
    let groundedOnRequired: boolean | undefined;
    if (requiredTools.length > 0) {
      const evidence = toolEvidence(params.runLedger);
      const effectiveRequired = filterEffectiveRequiredTools(requiredTools, {
        steps: params.steps,
        ledger: params.runLedger,
        evidence,
        runContract: params.kernelMeta?.runContract,
        taskContract: envelope.policy.taskContract,
      });
      groundedOnRequired = hasSuccessfulRequiredToolCall(evidence, effectiveRequired);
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
    const baseMetadata = base.metadata as Record<string, unknown>;
    const paused =
      params.pause !== undefined ||
      baseMetadata.awaitingApprovalFor !== undefined ||
      baseMetadata.awaitingInteractionFor !== undefined;
    const auxiliary = envelope.policy.auxiliaryPass === true;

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
      ...(typeof params.kernelMeta?.completionJudgmentRef === "string"
        ? { judgmentRef: params.kernelMeta.completionJudgmentRef }
        : {}),
    };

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
      : !enforced && finalBase.status === "failed" && outputEmpty && shouldSynthesizeAbstention(stopReason)
        ? buildStrategyResult({
            ...params,
            output: "",
            status: "failed",
            error: describeEmptyFailure(params.steps, { terminatedBy: stopReason, error: params.error }),
          })
        : finalBase;

    const resolvedText = typeof resolved.output === "string" ? resolved.output : "";
    const unrecoveredFailureReason =
      !paused &&
      !auxiliary &&
      !isUserStopReason(stopReason) &&
      envelope.rails.posture !== "plan" &&
      resolved.status === "completed" &&
      rawTerminatedBy !== "abstained"
        ? describeUnrecoveredFailure({
            output: resolvedText,
            ledger: params.runLedger,
            steps: params.steps,
          })
        : undefined;
    const unrecoveredResolved =
      unrecoveredFailureReason !== undefined
        ? buildStrategyResult({
            ...params,
            output: resolvedText,
            status: "failed",
            error: resolved.error ?? unrecoveredFailureReason,
            extraMetadata: {
              ...armExtraMetadata,
              terminatedBy: "unrecovered_failure",
              ...(params.extraMetadata?.["rawTerminatedBy"] !== undefined
                ? { rawTerminatedBy: "unrecovered_failure" }
                : {}),
            },
          })
        : resolved;

    const giveUpDecision = decideGiveUpGate({
      text: resolvedText,
      settled: unrecoveredResolved.status === "failed" || rawTerminatedBy === "abstained",
      rawTerminal,
      steps: params.steps,
      toolsVisible: params.toolsVisible,
      requiredToolCount: requiredTools.length,
      posture: envelope.rails.posture,
      task: envelope.rails.currentTurnText ?? envelope.policy.actionTask,
    });
    const giveUpAbstain = giveUpDecision.fires && giveUpDecision.giveUpArm;
    const gated = giveUpAbstain
      ? buildStrategyResult({
          ...params,
          output: resolvedText,
          status: "abstained",
          extraMetadata: {
            ...armExtraMetadata,
            terminatedBy: "abstained",
            ...(params.extraMetadata?.["rawTerminatedBy"] !== undefined
              ? { rawTerminatedBy: "abstained" }
              : {}),
            abstention: { reason: resolvedText, missing: [] as string[] },
          },
        })
      : unrecoveredResolved;

    const abstained = giveUpAbstain || rawTerminatedBy === "abstained";
    const budgetStopped =
      params.extraMetadata?.["budgetTerminalPartial"] === true ||
      (stopReason !== undefined && deriveTerminalAuthority({ terminatedBy: stopReason }) === "budget");
    const userStopped = !abstained && !paused && isUserStopReason(stopReason);
    const strategyDecision = strategyDeliveryDecision(
      params,
      { paused, abstained, budgetStopped: budgetStopped || userStopped, status: gated.status },
      resolvedText,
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
            error: gated.error ?? params.error,
            extraMetadata: { ...armExtraMetadata, ...honestEnvelopeMetadata(coverage) },
          });

    const childEnvelopes: CompletionEnvelope[] = [];
    for (const step of params.steps) {
      const stamped = step.metadata?.observationResult?.childEnvelopes;
      if (!stamped) continue;
      for (const e of stamped) {
        childEnvelopes.push({
          completionStatus: e.completionStatus,
          ...(e.harnessAuthoredOutput !== undefined ? { harnessAuthoredOutput: e.harnessAuthoredOutput } : {}),
          ...(e.budgetTerminalPartial !== undefined ? { budgetTerminalPartial: e.budgetTerminalPartial } : {}),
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
            extraMetadata: {
              ...armExtraMetadata,
              ...honestEnvelopeMetadata(coverage),
              ...honestEnvelopeMetadata(delegation),
              ...(coverage.verificationWarning !== undefined &&
              delegation.verificationWarning !== undefined &&
              coverage.verificationWarning !== delegation.verificationWarning
                ? { verificationWarning: `${coverage.verificationWarning}; ${delegation.verificationWarning}` }
                : {}),
            },
          });

    const forwarded = params.extraMetadata?.["outstandingCriteria"];
    const forwardedOutstanding = Array.isArray(forwarded)
      ? forwarded.filter((x): x is string => typeof x === "string")
      : [];
    const authorityArm =
      delegationCappedStatus !== finalResult.status
        ? "delegation-cap"
        : abstained
          ? undefined
          : unrecoveredFailureReason !== undefined
            ? "unrecovered-failure"
            : decisionRefused
              ? "gate-verdict"
              : userStopped
                ? "user-stop"
                : cappedStatus !== gated.status
                  ? "contract-coverage"
                  : enforced
                    ? (action.failure !== undefined ? "action-grounding" : "fabrication-guard")
                    : params.extraMetadata?.["rawTerminatedBy"] === STRATEGY_ERROR_TERMINATOR
                      ? undefined
                      : forwardedOutstanding.length > 0
                        ? "envelope-outstanding"
                        : undefined;

    const outstanding = [
      ...new Set([
        ...(coverage.outstandingCriteria ?? []),
        ...(delegation.outstandingCriteria ?? []),
        ...forwardedOutstanding,
        ...failedHandoffItems(params.kernelMeta, delegationResult.status, params.steps),
      ]),
    ];

    const rawFromExtra = params.extraMetadata?.["rawTerminatedBy"] ?? params.extraMetadata?.["terminatedBy"];
    const baseOutcomeMeta: TerminalOutcomeMeta = params.kernelMeta ?? {
      ...(typeof rawFromExtra === "string" ? { terminatedBy: rawFromExtra } : {}),
      ...(strategyDecision !== undefined ? { deliverableDecision: strategyDecision } : {}),
    };
    const outcomeMeta: TerminalOutcomeMeta = giveUpAbstain
      ? { ...baseOutcomeMeta, terminatedBy: "abstained" }
      : unrecoveredFailureReason !== undefined
        ? { ...baseOutcomeMeta, terminatedBy: "unrecovered_failure" }
        : baseOutcomeMeta;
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
      ...terminalReceiptFacts({
        ledger: params.runLedger,
        steps: params.steps,
        output: String(delegationResult.output ?? ""),
        contract: params.kernelMeta?.runContract ?? params.delivery?.runContract,
      }),
    };

    const td = params.kernelMeta?.terminalDecision;
    if ((td === undefined || strategyAccepted) && params.pause === undefined) {
      const statusCap = readStatusCap(params.extraMetadata?.["statusCap"]);
      yield* emitStrategyTerminalDecision({
        taskId: params.taskId,
        iteration: params.steps.filter((st) => st.type === "thought").length,
        outcome: terminalOutcome,
        ...(statusCap !== undefined ? { statusCap } : {}),
      });
    }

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
        extensions: {
          ...delegationResult.metadata.extensions,
          terminalOutcome,
          ...(td !== undefined ? { kernelIteration: td.iteration } : {}),
        },
      },
    };
    return judged as JudgedReasoningResult;
  });
}

/** Terminal mint for a strategy whose kernel pass paused (approval gate or user interaction). */
export function finalizePausedStrategyResult(
  params: {
    readonly strategy: BuildParams["strategy"];
    readonly steps: BuildParams["steps"];
    readonly pause: NonNullable<BuildParams["pause"]>;
    readonly start: number;
    readonly totalTokens: number;
    readonly totalInputTokens?: number;
    readonly totalOutputTokens?: number;
    readonly totalCost: number;
    readonly extraMetadata?: Record<string, unknown>;
  } & Omit<StrategyTerminalInput, "delivery">,
): Effect.Effect<JudgedReasoningResult, never, RunEnvelope> {
  const { pause, extraMetadata, ...terminal } = params;
  return finalizeStrategyResult({
    ...terminal,
    output: pause.output,
    status: "completed",
    pause,
    extraMetadata: {
      ...extraMetadata,
      terminatedBy: "end_turn" as const,
      rawTerminatedBy: pause.reason,
    },
  });
}
