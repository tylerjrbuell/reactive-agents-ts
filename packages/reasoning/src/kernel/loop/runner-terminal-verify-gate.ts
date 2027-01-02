/**
 * runner-terminal-verify-gate.ts — deterministic terminal verifier gate.
 *
 * Runs the configured Verifier once on a completed run's output, records the
 * DeliverableDecision and stamped KernelVerdict, and emits `deliverable_decision`.
 * No secondary LLM re-synthesis loops or heuristic prose rewrites.
 */
import { Effect } from "effect";
import type { LogEvent } from "@reactive-agents/observability";
import { LLMService } from "@reactive-agents/llm-provider";
import { contentText, harnessSynthesisDeliverable } from "@reactive-agents/core";
import type { TaskIntent } from "../../kernel/capabilities/comprehend/task-intent.js";
import { runTerminalSynthesis } from "./terminal-synthesis.js";
import { buildSynthesisPrompt } from "./output-synthesis.js";
import { authorityOf } from "../../kernel/capabilities/decide/authority.js";
import { decideGiveUpGate, reachesDomainTool } from "../../kernel/capabilities/sense/give-up-answer.js";
import { makeStep } from "../../kernel/capabilities/sense/step-utils.js";
import { guardDisabled } from "../../harness-config.js";
import {
  resolveResultSeverity,
  verifyAndEmit,
  terminalVerdictLogMessage,
  type Verifier,
} from "../../kernel/capabilities/verify/verifier.js";
import { hasVerifiedStallEvidence } from "../../kernel/capabilities/verify/honest-gap-report.js";
import { isInlineUncompressedResult } from "../../kernel/capabilities/verify/spill-grounding.js";
import { identifierGroundingOfRun } from "../../kernel/capabilities/verify/claimed-identifiers.js";
import { stampKernelVerdict } from "../../kernel/capabilities/verify/terminal-verdict-stamp.js";
import { VERIFIER_REJECTION_PREFIX, VERIFIER_ESCALATION_PREFIX } from "../verifier-message-prefixes.js";
import { emitGuardFired, emitKernelStateSnapshot } from "../../kernel/utils/diagnostics.js";
import {
  transitionState,
  type KernelState,
  type KernelInput,
  type KernelRunOptions,
} from "../../kernel/state/kernel-state.js";
import {
  collectValidatedObservations,
  commitDeliverable,
} from "./runner-helpers/deliverable.js";
import {
  deliverableEvidenceVerified,
  failedCheckReason,
  finalizeDeliverableDecision,
  rejectedCandidate,
  type RejectedCandidate,
} from "./runner-helpers/deliverable-decision.js";

/** Run the terminal verifier gate over a finalized `state`. */
export function runTerminalVerifierGate(args: {
  state: KernelState;
  readonly verifier: Verifier;
  readonly effectiveInput: KernelInput;
  readonly currentInput?: KernelInput;
  readonly taskIntent: TaskIntent;
  readonly currentOptions: KernelRunOptions;
  readonly emitLog: (event: LogEvent) => Effect.Effect<void, never>;
  readonly isAwaitingApproval: boolean;
  readonly isAwaitingInteraction: boolean;
  readonly isAbstained: boolean;
  readonly isBudgetTerminal: boolean;
  readonly isUserStop: boolean;
}): Effect.Effect<KernelState, never, LLMService> {
  return Effect.gen(function* () {
    let { state } = args;
    const {
      verifier,
      effectiveInput,
      taskIntent,
      currentOptions,
      emitLog,
      isAwaitingApproval,
      isAwaitingInteraction,
      isAbstained,
      isBudgetTerminal,
      isUserStop,
    } = args;

    const taskId = currentOptions.taskId ?? state.taskId;
    yield* emitKernelStateSnapshot({ state, taskId, iteration: state.iteration });

    const by = state.meta.terminatedBy;
    const isDispatcherEarlyStop =
      by === "dispatcher-early-stop" ||
      by === "dispatcher_early_stop" ||
      (typeof by === "string" && by.startsWith("controller_early_stop"));
    const toolsVisible =
      effectiveInput.availableToolSchemas !== undefined || effectiveInput.allToolSchemas !== undefined
        ? reachesDomainTool(effectiveInput)
        : undefined;
    const willAbstainOnEarlyStop =
      state.meta.abstention !== undefined ||
      (isDispatcherEarlyStop &&
        decideGiveUpGate({
          text: state.output ?? "",
          settled: false,
          rawTerminal: by,
          steps: state.steps,
          toolsVisible,
          requiredToolCount: effectiveInput.requiredTools?.length ?? 0,
          posture: effectiveInput.posture,
          task: effectiveInput.currentTurnText ?? effectiveInput.task,
        }).giveUpArm);

    if (
      state.status !== "done" ||
      !state.output ||
      isAwaitingApproval ||
      isAwaitingInteraction ||
      isAbstained ||
      willAbstainOnEarlyStop ||
      isBudgetTerminal ||
      isUserStop ||
      state.meta.deliverableDecision?.exitGate?.gateDecision === "handoff"
    ) {
      return state;
    }

    const inlineRefs = new Set<string>(
      (state.meta.inlineProjectedRefs as readonly string[] | undefined) ?? [],
    );
    for (const msg of state.messages) {
      if (
        msg.role === "tool_result" &&
        typeof msg.storedKey === "string" &&
        isInlineUncompressedResult(contentText(msg.content))
      ) {
        inlineRefs.add(msg.storedKey);
      }
    }
    const surfaceTools = [
      ...(effectiveInput.availableToolSchemas ?? []),
      ...(args.currentInput?.allToolSchemas ?? effectiveInput.allToolSchemas ?? []),
    ];
    const recallAvailable =
      surfaceTools.length === 0 ||
      state.toolsUsed.has("recall") ||
      surfaceTools.some((t) => t.name === "recall");

    const buildTerminalVerifyContext = (content: string) => ({
      action: "final-answer" as const,
      content,
      actionSuccess: true,
      task: effectiveInput.task,
      priorSteps: state.steps,
      requiredTools: effectiveInput.requiredTools,
      relevantTools: effectiveInput.relevantTools,
      toolsUsed: state.toolsUsed,
      availableUserTools: (effectiveInput.availableToolSchemas ?? []).map((t) => t.name),
      catalogToolNames: (args.currentInput?.allToolSchemas ?? effectiveInput.allToolSchemas ?? []).map((t) => t.name),
      identifierGrounding: identifierGroundingOfRun(state, effectiveInput),
      terminal: true,
      grounding: effectiveInput.grounding,
      fabricationGuard: effectiveInput.fabricationGuard,
      unverifiedExecutionClaimOff: guardDisabled(effectiveInput.harness, "unverified_execution_claim"),
      scratchpad: state.scratchpad,
      posture: effectiveInput.posture,
      deliveryScope: effectiveInput.deliveryScope,
      terminatedBy: state.meta.terminatedBy,
      terminalSite: state.meta.terminalSite,
      deliverableEvidenceVerified: deliverableEvidenceVerified(state.ledger),
      runContract: state.meta.runContract,
      inlineRefs,
      recallAvailable,
    });

    let verifiedContent = state.output;
    let verdict = yield* verifyAndEmit({
      verifier,
      context: buildTerminalVerifyContext(verifiedContent),
      taskId,
      iteration: state.iteration,
      onJudgmentRef: (ref) => {
        state = transitionState(state, { meta: { ...state.meta, completionJudgmentRef: ref } });
      },
    });

    const rejectedCandidates: RejectedCandidate[] = [];
    if (
      state.status === "done" &&
      state.output &&
      !verdict.verified &&
      verdict.checks.find((c) => !c.passed)?.name === "scaffold-leak"
    ) {
      const observations = collectValidatedObservations(state);
      const rawForSynthesis =
        observations.length > 0
          ? observations.map((o) => `[${o.toolName}] ${o.content}`).join("\n\n---\n\n")
          : state.output;
      const llmOpt = yield* Effect.serviceOption(LLMService);
      if (llmOpt._tag === "Some") {
        const repairGuidance =
          "Your previous answer was rejected because it described the structure of the tool result instead of synthesizing the actual values. Use the concrete fields (titles, scores, names, numbers) from the tool observations above and produce the answer the user requested. Do not describe the data, present it.";
        const repairPrompt =
          `${buildSynthesisPrompt(rawForSynthesis, taskIntent.format, effectiveInput.task, taskIntent)}\n\n${repairGuidance}`;
        const synthesisSystemPrompt = state.meta.lastSystemPrompt ?? effectiveInput.systemPrompt;
        const { content: repairedContent } = yield* runTerminalSynthesis(llmOpt.value, {
          prompt: repairPrompt,
          ...(synthesisSystemPrompt !== undefined ? { systemPrompt: synthesisSystemPrompt } : {}),
          ...(state.meta.lastProjectedMessages !== undefined && state.meta.lastProjectedMessages.length > 0
            ? { conversationMessages: state.meta.lastProjectedMessages }
            : {}),
          traceContext: { taskId, iteration: state.iteration },
        });
        if (repairedContent && repairedContent.trim().length > 0) {
          rejectedCandidates.push(rejectedCandidate(state, failedCheckReason(verdict)));
          state = commitDeliverable(
            state,
            harnessSynthesisDeliverable([], undefined, repairedContent),
          );
          verifiedContent = repairedContent;
          verdict = yield* verifyAndEmit({
            verifier,
            context: buildTerminalVerifyContext(repairedContent),
            taskId,
            iteration: state.iteration,
            onJudgmentRef: (ref) => {
              state = transitionState(state, { meta: { ...state.meta, completionJudgmentRef: ref } });
            },
          });
          yield* emitLog({
            _tag: "warning",
            message: verdict.verified
              ? "The answer echoed internal scaffolding, so it was rebuilt from the tool data."
              : "The answer echoed internal scaffolding; rebuilding it from the tool data did not pass verification either.",
            context: `[scaffold-leak-repair] re-verified=${verdict.verified} ${verdict.summary}`,
            timestamp: new Date(),
          });
        }
      }
    }

    let accepted = verdict.verified;
    const lastCandidate = accepted ? undefined : rejectedCandidate(state, failedCheckReason(verdict));

    if (!verdict.verified) {
      const verdictSeverity = resolveResultSeverity(verdict);
      const verdictLog = terminalVerdictLogMessage(verdict);
      yield* emitLog(
        verdictSeverity === "warn"
          ? {
              _tag: "log",
              level: "debug",
              source: "framework",
              message: verdictLog.message,
              ...(verdictLog.context !== undefined ? { fields: { context: verdictLog.context } } : {}),
              timestamp: new Date(),
            }
          : {
              _tag: "warning",
              message: verdictLog.message,
              context: verdictLog.context,
              timestamp: new Date(),
            },
      );

      const isHarnessDeliverable =
        state.meta.terminatedBy === "harness_deliverable" ||
        (state.meta.terminatedBy === "harness_synthesis" &&
          state.meta.terminalSite === "stall-deliverable" &&
          !hasVerifiedStallEvidence(state.steps, deliverableEvidenceVerified(state.ledger)));
      const onlyHarnessAuthorshipFailed =
        isHarnessDeliverable &&
        verdict.checks.every((c) => c.passed || c.name === "output-is-model-authored");
      const harnessAuthoredMeta = onlyHarnessAuthorshipFailed
        ? { meta: { ...state.meta, verificationWarning: verdict.summary, harnessAuthoredOutput: true } }
        : {};

      if (verdictSeverity === "escalate") {
        state = transitionState(state, {
          status: "failed",
          error: `${VERIFIER_ESCALATION_PREFIX}${verdict.summary}`,
          ...harnessAuthoredMeta,
        });
      } else if (verdict.softFail && verdictSeverity !== "reject" && !isHarnessDeliverable) {
        accepted = true;
        state = transitionState(state, {
          meta: { ...state.meta, verificationWarning: verdict.summary },
        });
      } else {
        state = transitionState(state, {
          status: "failed",
          error: `${VERIFIER_REJECTION_PREFIX}${verdict.summary}`,
          ...harnessAuthoredMeta,
        });
      }

      const fabCheck = verdict.checks.find(
        (c) => c.name === "output-not-fabricated-measurement" && !c.passed,
      );
      if (fabCheck !== undefined) {
        state = transitionState(state, {
          steps: [
            ...state.steps,
            makeStep(
              "harness_signal",
              `⚠️ fabrication guard: ${fabCheck.reason ?? "fabricated measurement rejected"}`,
              {
                intervention: {
                  actor: "fabrication-guard",
                  authorityClass: authorityOf("fabrication-guard"),
                  evidence: (fabCheck.reason ?? "fabricated measurement with no tool evidence").slice(0, 200),
                  whatChanged: "fabrication-guard: terminal output rejected (fabricated measurement)",
                  iter: state.iteration,
                },
              },
            ),
          ],
        });
      }
    }

    const finalRejected = state.status === "failed" ? lastCandidate : undefined;
    state = finalizeDeliverableDecision(state, {
      accepted,
      verdictSummary: verdict.summary,
      why: accepted
        ? (verdict.verified ? "verified" : "advisory-softfail")
        : failedCheckReason(verdict),
      rejected: rejectedCandidates,
      ...(finalRejected ? { finalRejected } : {}),
      verifier: {
        verified: verdict.verified,
        failedChecks: verdict.checks.filter((c) => !c.passed).map((c) => c.name),
      },
      kernelVerdict: stampKernelVerdict(verdict, verifiedContent),
      ...(verdict.reportsToolGap === true ? { reportsToolGap: true as const } : {}),
    });

    const decision = state.meta.deliverableDecision;
    yield* emitGuardFired({
      taskId,
      iteration: state.iteration,
      guard: "deliverable_decision",
      outcome: accepted ? "pass" : "block",
      reason: decision?.why ?? "",
      metadata: {
        chosen: decision?.chosen,
        accepted,
        rejected: decision?.rejected ?? [],
        terminatedBy: state.meta.terminatedBy ?? null,
      },
    });
    return state;
  });
}
