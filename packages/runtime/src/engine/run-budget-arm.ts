// Issue #232 Gap 2 — arm ONE run-scoped spend meter around the WHOLE run.
//
// `ReasoningService.execute` used to create a meter per execution, so the meter
// was per-pass, not per-run. Auxiliary passes that call `execute` WITHOUT
// `budgetLimits` (the verification THINK retry in `verification-think-retry.ts`,
// the post-think continuation hooks) therefore armed NO meter and were
// unbudgeted — a run could exceed its cap by a full auxiliary pass.
//
// The runtime's `ExecutionEngine.execute` is the true once-per-run boundary
// (`agent.run()` → one `execute(task)`; a delegated child runs its OWN engine,
// arms its OWN meter here, and its reported spend folds into the parent's meter
// via `sub-agent-executor.ts` (W5.4) — child calls never feed the parent's
// meter directly, so nothing is counted twice), so the meter is armed HERE.
// Every LLM call the run makes — the main reasoning pass AND every auxiliary
// pass, planner, synthesis, classifier, quality gate, structured-output call —
// flows through the observable wrapper and feeds this one accumulator, and the
// kernel runner seeds `state.meta.runBudgetLimits` from the ambient limits so
// each kernel enforces the run limit even when the pass supplies no
// `budgetLimits`.
//
// Reported-spend truth (2026-11-05): the meter is armed on EVERY run, budget or
// not, because it is the ONE source of the run's reported spend
// (`settleRunSpend` copies it onto ctx before cost-track / completion / result
// assembly). Before, `tokensUsed` summed what each reasoning pass reported about
// itself, which missed every call outside a pass's own tally (ablation: 9,985
// reported vs 18,639 billed on a no-switch rw-7 run). Without `.withBudget()`
// the meter carries NO limits, so no budget decision changes: the Arbitrator and
// `isBudgetExhausted` compute no budget signal without limits.
// `runBudgetSpend` on the result still rides only when a budget was declared
// (`budgetedRunMeter`).

import { Effect, FiberRef } from "effect";
import {
  CurrentRunBudget,
  addRunSpend,
  costSumOf,
  makeRunBudgetMeter,
  settleRunMeter,
  withRunBudgetMeter,
  type RunBudgetMeter,
} from "@reactive-agents/reasoning";
import type { ExecutionContext } from "../types.js";
import { hasInFlightLlmCall } from "./llm-in-flight.js";
import { costCompleteField } from "./finalize/run-cost.js";

/** Spend of a call whose usage never arrived: nothing counted, cost unknown. */
export const UNKNOWN_SPEND = { tokens: 0, cost: 0, costComplete: false, llmCalls: 0 } as const;
import { rootContext } from "@reactive-agents/core";
import { ensureRunScope, getRunSlot } from "@reactive-agents/core/internal/run-scope";
import { childAgentsSlot } from "../child-agents.js";

/** Structural mirror of the runtime's `BudgetLimits` (see `builder.ts`). */
export interface RunBudgetArmLimits {
  readonly tokenLimit?: number;
  readonly costLimit?: number;
  readonly warningRatio?: number;
  /** Strict cost ceiling (see `BudgetLimits.strict`); carried to the kernel with the limits. */
  readonly strict?: boolean;
}

/**
 * Wrap a run's `execute` with a fresh ambient run-scoped spend meter. Always
 * arms the meter (it is the run's reported-spend source); attaches `budgetLimits`
 * only when declared, so an un-budgeted run gets accounting with no budget rule.
 *
 * `armRunBudget` is called ONCE at engine construction, but the returned function
 * runs once per RUN (`execute(task)`), so the meter is created inside the
 * returned function — one fresh meter per run, never shared across runs.
 *
 * `timeoutMs` is the run's execution timeout (`.withTimeout(ms)`). When it is
 * set (non-zero, the same rule the engine uses to apply the timeout) the meter
 * also records the run's start time and time limit, which the resource meter
 * reads as time left (GH #329). No budget rule reads them. Without a timeout
 * the meter is exactly the accounting meter every run gets.
 */
export const armRunBudget = <T extends { readonly id: unknown; readonly agentId?: unknown }, A, E, R>(
  execute: (task: T) => Effect.Effect<A, E, R>,
  budgetLimits: RunBudgetArmLimits | undefined,
  timeoutMs?: number,
): ((task: T) => Effect.Effect<A, E, R>) =>
  (task: T) =>
    withRunBudgetMeter(execute(task), makeRunBudgetMeter(timeoutMs ? { timeoutMs } : undefined), budgetLimits).pipe(      // An engine driven directly (tests, embedders) still runs inside its own
      // run scope; inside a runtime run (startRun) or a sub-agent's child
      // scope this changes nothing.
      ensureRunScope(() => rootContext(String(task.id), String(task.agentId ?? "agent"))),
    );

/**
 * Copy the run meter's live total onto `ctx` as the run's reported spend.
 *
 * The ONE place `ctx.tokensUsed` / `ctx.cost` become the run's real LLM spend:
 * every call the observable wrapper saw (kernel iterations, planner, synthesis,
 * classifier, quality gate, structured output) plus every delegated child's
 * folded spend. Called once after the last in-run LLM work (verify, quality
 * gate, memory flush) and before cost-track, completion logs and result
 * assembly, so every downstream reader sees the same number. No-op when no
 * meter is armed (an engine driven outside `armRunBudget`).
 *
 * Also settles the meter (`settleRunMeter`): spend after this point (the
 * forked debrief synthesis, any post-settle call) is ignored by the meter, so
 * the total copied here and `runBudgetSpend` read later cannot diverge. The
 * meter owns the "no spend after settle" rule; callers need no detach.
 *
 * A half the meter does not know (some call reported a total only) is
 * recorded absent, never as 0. Cost completeness rides the split: when some
 * call had no known price, `ctx.cost` is a lower bound and the split records
 * `costComplete: false` (read through reasoning's `costSumOf`).
 */
const isPausedMetadata = (metadata: Readonly<Record<string, unknown>>): boolean => {
  if (
    metadata.awaitingApprovalFor !== undefined ||
    metadata.awaitingInteractionFor !== undefined ||
    metadata.terminatedBy === "awaiting-approval" ||
    metadata.terminatedBy === "awaiting-interaction"
  ) {
    return true;
  }
  const rr = metadata.reasoningResult;
  if (typeof rr !== "object" || rr === null) return false;
  const rrMeta = (rr as { readonly metadata?: unknown }).metadata;
  if (typeof rrMeta !== "object" || rrMeta === null) return false;
  const rec = rrMeta as Readonly<Record<string, unknown>>;
  return (
    rec.awaitingApprovalFor !== undefined ||
    rec.awaitingInteractionFor !== undefined ||
    rec.terminatedBy === "awaiting-approval" ||
    rec.terminatedBy === "awaiting-interaction"
  );
};

export const settleRunSpend = <C extends Pick<ExecutionContext, "tokensUsed" | "cost" | "metadata">>(
  ctx: C,
): Effect.Effect<C> =>
  Effect.gen(function* () {
    // A call started but never reported (interrupted in flight, e.g. raced by
    // a timeout) may be billed with no usage the meter could add: the run's
    // cost is a lower bound (llm-in-flight.ts).
    if (yield* hasInFlightLlmCall) yield* addRunSpend(UNKNOWN_SPEND);
    // A background child still running as the run settles is stopped here, while
    // the meter is live: its executor folds the spend it had made on interruption
    // (a settled meter would ignore it). What it was mid-call on is unknown: the
    // run's cost stays a lower bound.
    const children = yield* getRunSlot(childAgentsSlot);
    const unfinished = children.runningBackground() > 0;
    const paused = isPausedMetadata(ctx.metadata as Readonly<Record<string, unknown>>);
    if (unfinished && !paused) yield* children.close();
    if (unfinished) yield* addRunSpend(UNKNOWN_SPEND);
    const meter = yield* FiberRef.get(CurrentRunBudget);
    if (meter === null) return ctx;
    settleRunMeter(meter);
    return {
      ...ctx,
      tokensUsed: meter.tokens,
      cost: meter.cost,
      metadata: { ...ctx.metadata, [SETTLED_SPLIT_KEY]: splitOf(meter) },
    };
  });

/**
 * The run meter's accounting-only fields, settled alongside `tokensUsed`/`cost`
 * so the result reports the prompt/completion split and the call count from
 * the SAME source as the total (they cannot disagree with it).
 *
 * A half is absent when the meter does not know it (a call reported a total
 * only); it is never reported as 0.
 */
export interface SettledRunSplit {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly llmCalls: number;
  /**
   * `false` when at least one metered call had no known price, so the run's
   * `cost` understates its spend. Absent = complete (only `false` is written).
   */
  readonly costComplete?: false;
}

const SETTLED_SPLIT_KEY = "settledRunSplit";

const splitOf = (meter: RunBudgetMeter): SettledRunSplit => ({
  ...(meter.inputTokens !== undefined ? { inputTokens: meter.inputTokens } : {}),
  ...(meter.outputTokens !== undefined ? { outputTokens: meter.outputTokens } : {}),
  llmCalls: meter.llmCalls ?? 0,
  ...costCompleteField(costSumOf(meter).complete),
});

const isOptionalNumber = (v: unknown): boolean => v === undefined || typeof v === "number";

const isSettledRunSplit = (v: unknown): v is SettledRunSplit =>
  typeof v === "object" &&
  v !== null &&
  isOptionalNumber((v as Record<string, unknown>)["inputTokens"]) &&
  isOptionalNumber((v as Record<string, unknown>)["outputTokens"]) &&
  isOptionalNumber((v as Record<string, unknown>)["cacheReadTokens"]) &&
  isOptionalNumber((v as Record<string, unknown>)["cacheWriteTokens"]) &&
  ((v as Record<string, unknown>)["costComplete"] === undefined ||
    (v as Record<string, unknown>)["costComplete"] === false) &&
  typeof (v as Record<string, unknown>)["llmCalls"] === "number";

/** The split `settleRunSpend` recorded; `undefined` when no meter was settled. */
export const readSettledRunSplit = (
  metadata: Readonly<Record<string, unknown>>,
): SettledRunSplit | undefined => {
  const v = metadata[SETTLED_SPLIT_KEY];
  return isSettledRunSplit(v) ? v : undefined;
};

/**
 * The run meter, exposed only when the run declared a budget; `null` otherwise
 * so `metadata.runBudgetSpend` stays absent on un-budgeted runs
 * (wire-or-delete honesty). The engine passes the ambient meter it read and
 * whether its own config declared a budget (`config.budgetLimits !== undefined`,
 * the same value it handed {@link armRunBudget}). A delegated child runs its own
 * engine with its own config, so a parent's budget flag never reaches a child.
 * Pure: the flag is engine config, known once at construction, not run state.
 */
export const budgetedRunMeter = (meter: RunBudgetMeter | null, declared: boolean): RunBudgetMeter | null =>
  declared ? meter : null;
