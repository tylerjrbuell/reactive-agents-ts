/**
 * runner-helpers/loop-guidance.ts — graduated response to a loop detection.
 *
 * A detection is not a verdict. The detector patterns read a window of recent
 * steps; a single hit proves the model is repeating itself, not that the run is
 * lost (an agent that struggles to get a call right deserves to be told and
 * given room, especially on long-horizon work). So the FIRST detections are
 * answered with model-visible PendingGuidance (never a stray USER message,
 * AGENTS pitfall 9) and the pass continues. Only SUSTAINED zero-progress, i.e.
 * the pattern still tripping after {@link loopGuidanceBudget} guidance cycles
 * with no progress action in between, falls through to the strategy switch /
 * `resolveDetectedLoop` stop path.
 *
 * "Sustained" is DERIVED from the step list (guidance signals stamped after the
 * last progress action, progress = the ONE arbiter's verdict, state-delta
 * aware), so it needs no carrier field and resets itself the moment the run
 * shows real progress.
 *
 * Budget (documented thresholds): `2 + floor(maxIterations / 20)`, capped at 6;
 * a long-horizon run (`.withLongHorizon()` or a long-classified contract) gets
 * +2, capped at 8. maxIterations 10 -> 2, 40 -> 4, 100+ -> 6, long-horizon 100+ -> 8.
 */

import { Effect } from "effect";
import { authorityOf } from "../../capabilities/decide/authority.js";
import { classifyActions, type LoopDetection } from "../../capabilities/reflect/loop-detector.js";
import { stepsSinceLoopResume } from "../../capabilities/reflect/loop-resume-epoch.js";
import { makeStep } from "../../capabilities/sense/step-utils.js";
import { contributeGuidance, type GuidanceSignal } from "../../state/guidance-channel.js";
import { transitionState, type KernelState } from "../../state/kernel-state.js";
import { HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../state/kernel-constants.js";
import { resolveToolRecovery } from "../../state/tool-recovery.js";
import { emitGuardFired } from "../../utils/diagnostics.js";
import { stepRecoveryFacts } from "./recovery-steering.js";

/** Intervention actor stamped on every graduated loop-guidance step. */
export const LOOP_GUIDANCE_ACTOR = "loop-guidance";

const BASE_BUDGET = 2;
const PER_ITERATIONS = 20;
const BUDGET_CAP = 6;
const LONG_HORIZON_BONUS = 2;
const LONG_HORIZON_CAP = 8;

/** Guidance cycles a run gets (per stretch of zero progress) before a loop verdict may stop it. */
export function loopGuidanceBudget(maxIterations: number, longHorizon: boolean): number {
  const base = Math.min(BUDGET_CAP, BASE_BUDGET + Math.floor(Math.max(0, maxIterations) / PER_ITERATIONS));
  return longHorizon ? Math.min(LONG_HORIZON_CAP, base + LONG_HORIZON_BONUS) : base;
}

/** Guidance cycles issued since the last progress action (0 once the run progresses). */
export function loopGuidanceCycles(allSteps: readonly KernelState["steps"][number][]): number {
  // A resumed loop stop starts a new epoch: guidance issued before it is no longer spent.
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
 * Answer a detection with guidance while the run's budget lasts. Returns the
 * guided state (status back to "thinking"), or `null` when the budget is spent
 * and the caller must proceed to the strategy switch / stop path.
 */
export function applyLoopGuidance(args: {
  readonly state: KernelState;
  readonly detection: LoopDetection;
  readonly maxIterations: number;
  readonly longHorizon: boolean;
  readonly taskId: string;
  /** `loopDetection.guidanceCycles`: explicit budget (0 = stop on first detection). */
  readonly budgetOverride?: number;
  /**
   * `disabledGuards: ["loop_guidance"]` (measurement only). The warning is
   * still recorded as a guidance cycle, so the budget runs out and the run
   * stops exactly when it would have; the model is not sent the line, and no
   * `guard-fired` event claims the guard acted.
   */
  readonly guidanceOff?: boolean;
}): Effect.Effect<KernelState | null, never> {
  return Effect.gen(function* () {
    const { state, detection } = args;
    const budget = args.budgetOverride ?? loopGuidanceBudget(args.maxIterations, args.longHorizon);
    const used = loopGuidanceCycles(state.steps);
    if (used >= budget) return null;
    const count = `loop warning ${used + 1} of ${budget}: the run is stopped only if this continues with no progress`;
    // A loop on one (domain) tool is a switch fact for the turn's ONE recovery
    // decision (state/tool-recovery.ts): loop guidance writes no recovery line
    // of its own, so it can never contradict a retry from the controller or
    // the kernel steer. The fact carries the loop note (no instruction); the
    // decision's line carries the instruction, including a persistently
    // failing tool's state (tool-health.ts). Any other loop gets the
    // detector's words and the count in `loopWarning`, a non-recovery slot.
    const loopTool =
      detection.tool !== undefined && !META_TOOLS.has(detection.tool) && !HARNESS_PSEUDO_TOOLS.has(detection.tool)
        ? detection.tool
        : undefined;
    const guidanceSignals: readonly GuidanceSignal[] =
      loopTool !== undefined
        ? [{ kind: "toolRecovery", decision: resolveToolRecovery(state.pendingGuidance?.toolRecovery, {
            facts: {
              ...stepRecoveryFacts(state.steps, { tool: loopTool, streak: 1 }),
              loop: { note: `Loop detected: ${loopTool} repeated without progress (${count}).` },
            },
            source: "loop-guidance",
            trigger: "stall",
          }) }]
        : [{ kind: "loopDetected", detected: true }, { kind: "loopWarning", text: `${detection.message} (${count}.)` }];
    const text = guidanceSignals.map((s) => (s.kind === "toolRecovery" ? s.decision.text : s.kind === "loopWarning" ? s.text : "")).join("");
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
        // The cycle record (the budget counts these) stays when the guard is
        // off, so the stop comes at the same detection either way.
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
      ...(off
        ? {}
        : {
            pendingGuidance: contributeGuidance(state.pendingGuidance, guidanceSignals),
          }),
      error: null,
    });
  });
}
