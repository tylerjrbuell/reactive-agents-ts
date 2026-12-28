/**
 * runner-helpers/loop-resolution.ts — Bounded soft-nudge guidance and terminal
 * loop resolution.
 *
 * First detections within {@link loopGuidanceBudget} emit model-visible
 * PendingGuidance (`applyLoopGuidance`) and let the pass continue. Once the
 * guidance budget is exhausted with no intervening progress, `resolveDetectedLoop`
 * routes confirmed runaway loops through recovery steering, deliverable assembly,
 * or the sole exit gate (`proposeExit` / `proposeHarnessExit`).
 */
import { Effect } from "effect";
import type { LogEvent } from "@reactive-agents/observability";
import { modelSynthesisDeliverable, sentinelDeliverable, type Deliverable } from "@reactive-agents/core";
import { makeStep } from "../../../kernel/capabilities/sense/step-utils.js";
import { authorityOf } from "../../../kernel/capabilities/decide/authority.js";
import { classifyActions, type LoopDetection } from "../../capabilities/reflect/loop-detector.js";
import { stepsSinceLoopResume } from "../../capabilities/reflect/loop-resume-epoch.js";
import { hasUnresolvedThoughts, lastDeliverableText } from "../../capabilities/reflect/unresolved-steps.js";
import { injectSignal, requiredToolTarget } from "../../capabilities/reflect/signal-injection.js";
import { UNRESOLVED_DELIVERABLE, carriedProtocolStrikes } from "../../capabilities/reason/unresolved-tool-call.js";
import {
  transitionState,
  type KernelState,
  type KernelInput,
  type KernelRunOptions,
} from "../../../kernel/state/kernel-state.js";
import { contributeGuidance, type GuidanceSignal } from "../../state/guidance-channel.js";
import { HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";
import { resolveToolRecovery, toolRecoveryTarget } from "../../state/tool-recovery.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import {
  proposeExit,
  proposeHarnessExit,
  type ExitDisposition,
  type ExitProposal,
} from "../exit-gate.js";
import type { TerminateReason } from "../terminate-reason.js";
import { buildLoopStopRecord } from "../loop-stop.js";
import {
  assembleDeliverable,
  deliverableTerminationReason,
  countDeliverableCandidates,
} from "./deliverable.js";
import { getToolFailureRecovery, steerRecoveryDecision, stepRecoveryFacts } from "./recovery-steering.js";
import { missingRequiredToolsForInput } from "./state-queries.js";

export const LOOP_GUIDANCE_ACTOR = "loop-guidance";

const BASE_BUDGET = 2;
const PER_ITERATIONS = 20;
const BUDGET_CAP = 6;
const LONG_HORIZON_BONUS = 2;
const LONG_HORIZON_CAP = 8;

/** Guidance cycles a run gets per stretch of zero progress before loop resolution may stop it. */
export function loopGuidanceBudget(maxIterations: number, longHorizon: boolean): number {
  const base = Math.min(BUDGET_CAP, BASE_BUDGET + Math.floor(Math.max(0, maxIterations) / PER_ITERATIONS));
  return longHorizon ? Math.min(LONG_HORIZON_CAP, base + LONG_HORIZON_BONUS) : base;
}

/** Guidance cycles issued since the last substantive action (resets on progress or loop resume). */
export function loopGuidanceCycles(allSteps: readonly KernelState["steps"][number][]): number {
  const steps = stepsSinceLoopResume(allSteps);
  const verdicts = classifyActions(steps);
  let cycles = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.type === "action" && verdicts.get(s)?.kind === "substantive") break;
    if (s.type === "harness_signal" && (s.metadata?.intervention as { actor?: string } | undefined)?.actor === LOOP_GUIDANCE_ACTOR) {
      cycles++;
    }
  }
  return cycles;
}

/**
 * Answer a loop detection with bounded soft-nudge PendingGuidance while budget
 * lasts. Returns guided state (`status: "thinking"`), or `null` once exhausted.
 */
export function applyLoopGuidance(args: {
  readonly state: KernelState;
  readonly detection: LoopDetection;
  readonly maxIterations: number;
  readonly longHorizon: boolean;
  readonly taskId: string;
  readonly budgetOverride?: number;
  readonly guidanceOff?: boolean;
}): Effect.Effect<KernelState | null, never> {
  return Effect.gen(function* () {
    const { state, detection } = args;
    const budget = args.budgetOverride ?? loopGuidanceBudget(args.maxIterations, args.longHorizon);
    const used = loopGuidanceCycles(state.steps);
    if (used >= budget) return null;
    const count = `loop warning ${used + 1} of ${budget}: the run is stopped only if this continues with no progress`;
    const loopTool =
      detection.tool !== undefined && !META_TOOLS.has(detection.tool) && !HARNESS_PSEUDO_TOOLS.has(detection.tool)
        ? detection.tool
        : undefined;
    const guidanceSignals: readonly GuidanceSignal[] =
      loopTool !== undefined
        ? [{
            kind: "toolRecovery",
            decision: resolveToolRecovery(state.pendingGuidance?.toolRecovery, {
              facts: {
                ...stepRecoveryFacts(state.steps, { tool: loopTool, streak: 1 }),
                loop: { note: `Loop detected: ${loopTool} repeated without progress (${count}).` },
              },
              source: "loop-guidance",
              trigger: "stall",
            }),
          }]
        : [{ kind: "loopDetected", detected: true }, { kind: "loopWarning", text: `${detection.message} (${count}.)` }];
    const text = guidanceSignals
      .map((s) => (s.kind === "toolRecovery" ? s.decision.text : s.kind === "loopWarning" ? s.text : ""))
      .join("");
    const off = args.guidanceOff === true;
    if (!off) {
      yield* emitGuardFired({
        taskId: args.taskId,
        iteration: state.iteration,
        guard: "loop_guidance",
        outcome: "redirect",
        reason: detection.pattern.name,
        metadata: { pattern: detection.pattern.id, cycle: used + 1, budget, ...detection.evidence },
      });
    }
    return transitionState(state, {
      status: "thinking",
      steps: [
        ...state.steps,
        makeStep("harness_signal", off ? `loop warning ${used + 1}/${budget} not sent (loop_guidance off)` : `⚠️ ${text}`, {
          intervention: {
            actor: LOOP_GUIDANCE_ACTOR,
            authorityClass: authorityOf(LOOP_GUIDANCE_ACTOR),
            evidence: `pattern ${detection.pattern.id} (${detection.pattern.name}); warning ${used + 1}/${budget}`,
            whatChanged: off
              ? "loop-guidance off: cycle counted, no warning sent"
              : "loop-guidance: graduated warning instead of stopping the run",
            iter: state.iteration,
          },
        }),
      ],
      ...(off ? {} : { pendingGuidance: contributeGuidance(state.pendingGuidance, guidanceSignals) }),
      error: null,
    });
  });
}

export type LoopResolutionOutcome = "break" | "next";

export interface LoopResolutionArgs {
  readonly state: KernelState;
  readonly currentInput: KernelInput;
  readonly currentOptions: KernelRunOptions;
  readonly loopMsg: string;
  readonly detection?: LoopDetection | null;
  readonly failureRecoveryRedirects: number;
  readonly requiredToolNudgeCount: number;
  readonly maxFailureRecoveryRedirects: number;
  readonly maxRequiredToolNudges: number;
  readonly emitLog: (event: LogEvent) => Effect.Effect<void, never>;
}

export interface LoopResolutionResult {
  readonly outcome: LoopResolutionOutcome;
  readonly exit?: ExitDisposition;
  readonly state: KernelState;
  readonly failureRecoveryRedirects: number;
  readonly requiredToolNudgeCount: number;
}

/**
 * Resolve a confirmed runaway loop (after guidance budget is exhausted and no
 * strategy switch was taken). Every terminal exit proposes to the exit gate.
 */
export function resolveDetectedLoop(
  args: LoopResolutionArgs,
): Effect.Effect<LoopResolutionResult, never, never> {
  return Effect.gen(function* () {
    const {
      currentInput,
      currentOptions,
      loopMsg,
      maxFailureRecoveryRedirects,
      maxRequiredToolNudges,
      emitLog,
    } = args;
    const det = args.detection;
    const loopMeta = det ? { pattern: det.pattern.id, patternName: det.pattern.name, ...det.evidence } : {};
    const loopError = det?.devHint !== undefined ? `${loopMsg}\n${det.devHint}` : loopMsg;
    let state = args.state;
    let failureRecoveryRedirects = args.failureRecoveryRedirects;
    let requiredToolNudgeCount = args.requiredToolNudgeCount;

    const propose = (
      kind: ExitProposal["kind"],
      reason: TerminateReason,
      deliverable: Deliverable,
      event: { readonly reason: string; readonly metadata: Record<string, unknown> },
    ) =>
      Effect.map(
        proposeExit({
          state,
          proposal: {
            proposedBy: "loop_resolution",
            kind,
            reason,
            deliverable,
            extraMeta: { terminalSite: "loop-resolution", loopStop: buildLoopStopRecord(state, { reason, detection: det }) },
            failure: { error: loopError, stampReason: true },
            detail: loopMsg,
            guardEvent: { guard: "loop_resolution", ...event },
          },
          input: currentInput,
          maxIterations: currentOptions.maxIterations,
          taskId: currentOptions.taskId ?? state.taskId,
        }),
        (gated): LoopResolutionResult => ({
          outcome: gated.decision === "deny-once" ? "next" : "break",
          exit: gated,
          state: gated.state,
          failureRecoveryRedirects,
          requiredToolNudgeCount,
        }),
      );

    const recovery = getToolFailureRecovery(state, currentInput);
    if (recovery.failedUnresolved.length > 0 && failureRecoveryRedirects < maxFailureRecoveryRedirects) {
      failureRecoveryRedirects++;
      const decision = steerRecoveryDecision(state, recovery, failureRecoveryRedirects, maxFailureRecoveryRedirects, "loop");
      const guidance = decision.text;
      const recoverySignal = yield* injectSignal(state, {
        taskId: currentOptions.taskId ?? state.taskId,
        signalKind: "redirect",
        origin: "runner.ts:1173",
        content: guidance,
        target: toolRecoveryTarget(decision),
        field: "toolRecovery",
        metadata: {
          failedTools: recovery.failedUnresolved,
          redirectCount: failureRecoveryRedirects,
          trigger: "loop",
          branch: decision.branch,
        },
      });
      state = transitionState(recoverySignal.state, {
        status: "thinking",
        steps: [
          ...recoverySignal.state.steps,
          makeStep("harness_signal", `⚠️ ${guidance}`, {
            intervention: {
              actor: "recovery-steering",
              authorityClass: authorityOf("recovery-steering"),
              evidence: `unresolved tool failure(s): ${recovery.failedUnresolved.join(", ")}; redirect #${failureRecoveryRedirects}`,
              whatChanged: "recovery-steering: injected failure-recovery steering (loop)",
              iter: recoverySignal.state.iteration,
            },
          }),
        ],
        pendingGuidance: contributeGuidance(
          recoverySignal.state.pendingGuidance,
          [{ kind: "toolRecovery", decision }],
          recoverySignal.pendingSignals,
        ),
        error: null,
      });
      return { outcome: "next", state, failureRecoveryRedirects, requiredToolNudgeCount };
    }

    const loopArtifactCount = countDeliverableCandidates(state);
    if (loopArtifactCount > 0) {
      const missingRequiredByCount = missingRequiredToolsForInput(state, currentInput);
      if (missingRequiredByCount.length > 0) {
        requiredToolNudgeCount++;
        if (requiredToolNudgeCount > maxRequiredToolNudges) {
          yield* emitLog({
            _tag: "warning",
            message: `[harness-deliverable] Required-tool nudge budget exhausted in loop detection (${maxRequiredToolNudges}) — delivering ${loopArtifactCount} artifacts`,
            timestamp: new Date(),
          });
          const d = assembleDeliverable(state);
          return yield* propose("cap", deliverableTerminationReason(d), d, {
            reason: deliverableTerminationReason(d),
            metadata: { loopArtifactCount, trigger: "loop_required_tool_exhausted", ...loopMeta },
          });
        }
        const guidance =
          `Loop detected but required tool quota is still missing: ${missingRequiredByCount.join(", ")}. ` +
          `Call the missing required tool(s) now instead of finalizing.`;
        const nudgeSignal = yield* injectSignal(state, {
          taskId: currentOptions.taskId ?? state.taskId,
          signalKind: "nudge",
          origin: "runner.ts:1199",
          content: guidance,
          target: requiredToolTarget(missingRequiredByCount),
          field: "errorRecovery",
          metadata: { missingTools: missingRequiredByCount, trigger: "loop-with-missing-tools" },
        });
        state = transitionState(nudgeSignal.state, {
          status: "thinking",
          steps: [
            ...nudgeSignal.state.steps,
            makeStep("harness_signal", `⚠️ ${guidance}`, {
              intervention: {
                actor: "loop-missing-tools",
                authorityClass: authorityOf("loop-missing-tools"),
                evidence: `loop detected; missing required tool(s): ${missingRequiredByCount.join(", ")}`,
                whatChanged: "loop-missing-tools: steered model to call missing required tool(s)",
                iter: nudgeSignal.state.iteration,
              },
            }),
          ],
          pendingGuidance: contributeGuidance(
            nudgeSignal.state.pendingGuidance,
            [{ kind: "loopDetected", detected: true }, { kind: "requiredToolsPending", tools: missingRequiredByCount }, { kind: "errorRecovery", text: guidance }],
            nudgeSignal.pendingSignals,
          ),
          error: null,
        });
        return { outcome: "next", state, failureRecoveryRedirects, requiredToolNudgeCount };
      }

      const loopDeliverable = assembleDeliverable(state);
      yield* emitLog({
        _tag: "warning",
        message: `[harness-deliverable] Loop detected but ${loopArtifactCount} artifacts gathered — delivering instead of failing (source=${loopDeliverable.source})`,
        timestamp: new Date(),
      });
      return yield* propose("soft", deliverableTerminationReason(loopDeliverable), loopDeliverable, {
        reason: deliverableTerminationReason(loopDeliverable),
        metadata: { loopArtifactCount, source: loopDeliverable.source, ...loopMeta },
      });
    }

    const hasToolAttempts = state.steps.some((s) => s.type === "action");
    const noAnswer = sentinelDeliverable("no_substantive_output", loopMsg.slice(0, 200));
    if (hasToolAttempts) {
      return yield* propose("soft", "loop_graceful", noAnswer, {
        reason: "loop_failed",
        metadata: { loopArtifactCount: 0, trigger: "loop_with_tool_attempts", ...loopMeta },
      });
    }

    const lastThoughtContent = lastDeliverableText(state.steps);
    if (!lastThoughtContent && (hasUnresolvedThoughts(state.steps) || carriedProtocolStrikes(state.ledger) > 0)) {
      const exit = proposeHarnessExit(state, {
        proposedBy: "harness",
        end: { via: "terminate", options: { reason: "tool_call_unresolved", deliverable: UNRESOLVED_DELIVERABLE } },
      });
      return { outcome: "break", exit, state: exit.state, failureRecoveryRedirects, requiredToolNudgeCount };
    }
    if (lastThoughtContent && lastThoughtContent.trim().length > 0) {
      return yield* propose(
        "soft",
        "loop_graceful",
        modelSynthesisDeliverable({ type: "thought", content: lastThoughtContent, iteration: state.iteration }),
        { reason: "loop_graceful", metadata: { loopArtifactCount: 0, trigger: "graceful_thought", ...loopMeta } },
      );
    }
    return yield* propose("soft", "loop_graceful", noAnswer, {
      reason: "loop_failed",
      metadata: { loopArtifactCount: 0, trigger: "loop_no_thought_content", ...loopMeta },
    });
  });
}
