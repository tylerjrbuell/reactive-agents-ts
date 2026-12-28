/**
 * runner-terminal-verify-gate.ts — deterministic terminal verifier gate.
 *
 * Runs the configured Verifier once on a completed run's output, records the
 * DeliverableDecision and stamped KernelVerdict, and emits `deliverable_decision`.
 * No secondary LLM re-synthesis loops or heuristic prose rewrites.
 */
import { Effect } from "effect";
import type { LogEvent } from "@reactive-agents/observability";
import type { LLMService } from "@reactive-agents/llm-provider";
import type { TaskIntent } from "../../kernel/capabilities/comprehend/task-intent.js";
import { authorityOf } from "../../kernel/capabilities/decide/authority.js";
import { makeStep } from "../../kernel/capabilities/sense/step-utils.js";
import { guardDisabled } from "../../harness-config.js";
import {
  resolveResultSeverity,
  verifyAndEmit,
  terminalVerdictLogMessage,
  type Verifier,
} from "../../kernel/capabilities/verify/verifier.js";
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
  deliverableEvidenceVerified,
  failedCheckReason,
  finalizeDeliverableDecision,
  rejectedCandidate,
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

    if (
      state.status !== "done" ||
      !state.output ||
      isAwaitingApproval ||
      isAwaitingInteraction ||
      isAbstained ||
      isBudgetTerminal ||
      isUserStop ||
      state.meta.deliverableDecision?.exitGate?.gateDecision === "handoff"
    ) {
      return state;
    }

    const verifiedContent = state.output;
    const verdict = yield* verifyAndEmit({
      verifier,
      context: {
        action: "final-answer" as const,
        content: verifiedContent,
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
      },
      taskId,
      iteration: state.iteration,
      onJudgmentRef: (ref) => {
        state = transitionState(state, { meta: { ...state.meta, completionJudgmentRef: ref } });
      },
    });

    let accepted = verdict.verified;
    let harnessAuthoredVerified = false;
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

      const onlyHarnessAuthorshipFailed =
        state.meta.terminatedBy === "harness_deliverable" &&
        verdict.checks.every((c) => c.passed || c.name === "output-is-model-authored");

      if (onlyHarnessAuthorshipFailed) {
        state = transitionState(state, {
          meta: { ...state.meta, verificationWarning: verdict.summary, harnessAuthoredOutput: true },
        });
        if (deliverableEvidenceVerified(state.ledger)) {
          accepted = true;
          harnessAuthoredVerified = true;
        }
      } else if (verdictSeverity === "escalate") {
        state = transitionState(state, {
          status: "failed",
          error: `${VERIFIER_ESCALATION_PREFIX}${verdict.summary}`,
        });
      } else if (verdict.softFail) {
        accepted = true;
        state = transitionState(state, {
          meta: { ...state.meta, verificationWarning: verdict.summary },
        });
      } else {
        state = transitionState(state, {
          status: "failed",
          error: `${VERIFIER_REJECTION_PREFIX}${verdict.summary}`,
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
        ? (verdict.verified
            ? "verified"
            : harnessAuthoredVerified
              ? "harness-authored-verified-artifact"
              : "advisory-softfail")
        : failedCheckReason(verdict),
      rejected: [],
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
