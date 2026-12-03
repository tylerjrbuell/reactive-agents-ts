// File: src/kernel/loop/terminal-pipeline.ts
/**
 * The kernel terminal pipeline — the ONE entry that turns a finished loop into
 * the run's final state (Plan 9 Phase 2, one completion authority; AGENTS.md
 * pitfall 12).
 *
 * Every post-loop decision or rewrite of `state.output` / `state.status` is a
 * named, ordered step below. `runKernel()` calls `runKernelTerminalPipeline`
 * once and owns nothing else after the main loop; new terminal behavior (e.g. an
 * acceptance check) is a new step in {@link KERNEL_TERMINAL_STEPS}, never a new
 * call in the runner or a strategy.
 *
 * Where the rest of the terminal path sits, in order:
 *   1. In-loop, before the loop can end: the budget-band forced synthesis
 *      (`runner-helpers/pace-terminal.ts`, `budget_terminal`) and the model
 *      exit proposals (`decide/model-exit-proposal.ts` → `exit-gate.ts`). The
 *      provider adapter's `qualityCheck` is also in-loop (a pre-exit prompt the
 *      think guard injects, `reason/think-guards.ts`), not a terminal step.
 *   2. This pipeline (kernel state → final kernel state). Its entry settles a
 *      tool batch the last think emitted that no act ran (`pending-batch.ts`).
 *   3. The strategy result mint `finalizeStrategyResult`
 *      (`sense/finalize-result.ts`), reached through the strategy-run
 *      substrate: fabrication guard, abstention synthesis, give-up gate,
 *      contract-coverage and delegation caps, the `TerminalOutcome`, and the
 *      strategy-owned `terminal_decision` record.
 * Every deliverable render on that path goes through `runTerminalSynthesis`
 * (`terminal-synthesis.ts`).
 *
 * Step order is behavior: the fences are read ONCE at entry (before the
 * `complete` hooks and the cap proposal), exactly as the runner did inline.
 */
import { Effect } from "effect";
import type { LogEvent } from "@reactive-agents/observability";
import type { LLMService } from "@reactive-agents/llm-provider";
import type { TaskIntent } from "../capabilities/comprehend/task-intent.js";
import type { Verifier } from "../capabilities/verify/verifier.js";
import type {
  KernelContext,
  KernelInput,
  KernelRunOptions,
  KernelState,
  ThoughtKernel,
} from "../state/kernel-state.js";
import { runPhaseHooks } from "./phase-hooks.js";
import { settlePendingBatch } from "./pending-batch.js";
import { proposeCapExit } from "./exit-gate.js";
import {
  applyRequiredToolsFinalCheck,
  applyNonFinalAnswerDeliverable,
  applyOutputOwnershipCluster,
} from "./runner-post-loop-deliverable.js";
import { runTerminalVerifierGate } from "./runner-terminal-verify-gate.js";
import { runOutputQualityGate } from "./runner-output-quality-gate.js";
import { emitTerminalDecision } from "./runner-helpers/terminal-decision.js";
import { publishBudgetExhaustedAtTerminal } from "./budget-exhausted-terminal.js";
import { runPlanChecklistStep } from "./plan-checklist-step.js";
import { runLoopStopStep } from "./loop-stop.js";
import { applyKillswitchStop } from "./killswitch-stop.js";
import { isUserStopReason } from "./terminate-reason.js";

/**
 * Terminal kinds the answer-shaping steps must leave alone, read once at entry.
 *
 * - `isAwaitingApproval` / `isAwaitingInteraction`: a durable pause is a clean
 *   terminal (sentinel output + resume descriptor); verifying or synthesizing
 *   it would mangle the pause (e.g. the gated tool looks "required but uncalled").
 * - `isAbstained`: an honest decline; nothing to verify or synthesize.
 * - `isBudgetTerminal`: `budget_terminal` already ran its forced synthesis;
 *   re-verifying could null the partial answer (audit 05-#1) and
 *   re-synthesizing would double the spend.
 */
export interface TerminalFences {
  readonly isAwaitingApproval: boolean;
  readonly isAwaitingInteraction: boolean;
  readonly isAbstained: boolean;
  readonly isBudgetTerminal: boolean;
  /** A person's stop request: the answer so far ships as a labeled partial, never failed for unmet requirements or re-judged. */
  readonly isUserStop: boolean;
}

/** Read the {@link TerminalFences} off a finished loop's state. Pure. */
export function terminalFences(state: KernelState): TerminalFences {
  const by = state.meta.terminatedBy;
  return {
    isAwaitingApproval: by === "awaiting-approval",
    isAwaitingInteraction: by === "awaiting-interaction",
    isAbstained: by === "abstained",
    isBudgetTerminal: by === "budget_terminal",
    isUserStop: isUserStopReason(by),
  };
}

/** Everything the terminal steps read besides the state itself. */
export interface TerminalPipelineContext {
  readonly verifier: Verifier;
  /** The run's input as resolved at run start (verifier context, hooks). */
  readonly effectiveInput: KernelInput;
  /** The input of the pass that ended the loop (a strategy switch may change it). */
  readonly currentInput: KernelInput;
  readonly currentOptions: KernelRunOptions;
  readonly taskIntent: TaskIntent;
  readonly requiredTools: readonly string[];
  readonly emitLog: (event: LogEvent) => Effect.Effect<void, never>;
  readonly fences: TerminalFences;
}

/** The ordered step names — the pipeline's public shape (pinned). */
export const KERNEL_TERMINAL_STEPS = [
  "killswitch-stop",
  "complete-hooks",
  "cap-exit-proposal",
  "required-tools",
  "non-final-answer-deliverable",
  "output-ownership",
  "verify-gate",
  "quality-gate",
  "plan-checklist",
  "budget-exhausted",
  "terminal-decision",
  "loop-stop",
] as const;

export type KernelTerminalStepName = (typeof KERNEL_TERMINAL_STEPS)[number];

type TerminalStep = (
  state: KernelState,
  ctx: TerminalPipelineContext,
) => Effect.Effect<KernelState, never, LLMService>;

/** Step implementations, keyed by name; run in {@link KERNEL_TERMINAL_STEPS} order. */
const STEPS: { readonly [K in KernelTerminalStepName]: TerminalStep } = {
  // A compose killswitch stop hit a limit before the work was done: it ends failed (killswitch-stop.ts).
  "killswitch-stop": (state) => Effect.succeed(applyKillswitchStop(state)),
  // `complete` phase hooks fire once after the loop exits normally.
  "complete-hooks": (state, ctx) =>
    Effect.promise(() =>
      runPhaseHooks(ctx.effectiveInput.harnessPipeline, "after", "complete", state.iteration, state),
    ).pipe(Effect.as(state)),
  // §7.9 iteration cap → exit-gate proposal (Plan 8 item 3; see exit-gate.ts).
  "cap-exit-proposal": (state, ctx) =>
    proposeCapExit({ state, currentInput: ctx.currentInput, currentOptions: ctx.currentOptions }),
  // §8 missing required-tool quotas fail deterministically.
  "required-tools": (state, ctx) =>
    Effect.succeed(
      applyRequiredToolsFinalCheck({
        state,
        currentInput: ctx.currentInput,
        currentOptions: ctx.currentOptions,
        requiredTools: ctx.requiredTools,
        ...ctx.fences,
      }),
    ),
  // §8.5 non-authoritative termination → harness deliverable.
  "non-final-answer-deliverable": (state) => Effect.succeed(applyNonFinalAnswerDeliverable({ state })),
  // §8.7 output ownership consolidation + §8.8 empty-output fallback (a user stop keeps only model text).
  "output-ownership": (state, ctx) => applyOutputOwnershipCluster({ state, isUserStop: ctx.fences.isUserStop }),
  // §9.0 terminal verifier gate (D1 grounding / D2 scaffold-leak repairs, handoff).
  "verify-gate": (state, ctx) =>
    runTerminalVerifierGate({
      state,
      verifier: ctx.verifier,
      effectiveInput: ctx.effectiveInput,
      taskIntent: ctx.taskIntent,
      currentOptions: ctx.currentOptions,
      emitLog: ctx.emitLog,
      ...ctx.fences,
    }),
  // §9 output quality gate (format/harness-source synthesis, de-scaffold floor).
  "quality-gate": (state, ctx) =>
    runOutputQualityGate({
      state,
      effectiveInput: ctx.effectiveInput,
      taskIntent: ctx.taskIntent,
      emitLog: ctx.emitLog,
      ...ctx.fences,
    }),
  // Plan posture: the run ends with a durable checklist (derived from the reply when none was recorded).
  "plan-checklist": (state, ctx) => runPlanChecklistStep(state, ctx.currentInput),
  // Budget pre-guard stop → BudgetExhausted with kind/limit/used (emit-only).
  "budget-exhausted": (state, ctx) =>
    publishBudgetExhaustedAtTerminal(state, ctx.effectiveInput.agentId ?? "reasoning-agent"),
  // Observe the already-decided terminal decision (emit-only; no control flow).
  "terminal-decision": (state, ctx) =>
    emitTerminalDecision({ state, taskId: ctx.currentOptions.taskId ?? state.taskId }),
  // A loop-guard stop leaves a typed stop record and a final checkpoint, so it can be resumed (loop-stop.ts).
  "loop-stop": (state) => runLoopStopStep(state),
};

/** What the pipeline entry needs to settle a pending tool batch (`pending-batch.ts`). */
export interface PendingBatchRunner {
  /** The run's kernel: one act on the pending batch when the rule drains it. */
  readonly kernel: ThoughtKernel;
  /** The context of the pass that ended the loop. */
  readonly context: KernelContext;
}

/**
 * Run the kernel terminal pipeline over a finished loop's state. The entry
 * first settles a tool batch the model emitted but no act ran
 * ({@link settlePendingBatch}: drain it once on the iteration cap when it
 * writes an outstanding deliverable or calls a tool the exit gate still owes,
 * otherwise record it as dropped). The
 * fences are then derived, once, before any step runs.
 */
export function runKernelTerminalPipeline(
  state: KernelState,
  ctx: Omit<TerminalPipelineContext, "fences"> & PendingBatchRunner,
): Effect.Effect<KernelState, never, LLMService> {
  return Effect.gen(function* () {
    const { kernel, context, ...rest } = ctx;
    const settled = yield* settlePendingBatch(state, { kernel, context, currentOptions: ctx.currentOptions });
    const full: TerminalPipelineContext = { ...rest, fences: terminalFences(settled) };
    return yield* Effect.reduce(KERNEL_TERMINAL_STEPS, settled, (s, name) => STEPS[name](s, full));
  });
}
