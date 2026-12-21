/**
 * run-budget.ts — run-scoped LLM spend meter (Issue #231 / DEBT D-2026-10-05-P).
 *
 * Problem: the Arbitrator's pre-intent budget guard reads `state.tokens` /
 * `state.cost`, but `initialKernelState` resets both to 0 at every kernel start.
 * Multi-kernel strategies (plan-execute-reflect, reflexion, tree-of-thought,
 * blueprint) that also make DIRECT LLM calls outside the kernel loop therefore
 * hand each kernel a fresh budget pool, and their direct calls are never
 * counted at all — a live `.withBudget({ tokenLimit: 20_000 })` run reached
 * 25,675 tokens without halting.
 *
 * Fix: the observable LLM wrapper (`observable-llm.ts`) is the ONE chokepoint
 * every call path flows through (kernel think turns AND direct plan/reflexion/
 * ToT/blueprint calls, across all providers). It feeds this meter. The meter is
 * created ONCE per agent RUN and stored by reference on `state.meta.runBudgetMeter`
 * by the kernel runner, so the pure `arbitrationContextFromState` can read the
 * run's true cumulative spend instead of a per-kernel reset value.
 *
 * ── Why a plain mutable object, not an Effect `Ref` ──────────────────────────
 * `arbitrationContextFromState` is a PURE SYNCHRONOUS function (arbitrate() is
 * synchronous by design — see the BudgetSignal doc-block in arbitrator.ts). It
 * cannot `yield*` an Effect `Ref.get`. A plain mutable accumulator is readable
 * synchronously. Numeric `+=` is atomic in single-threaded JS, and every LLM
 * call for a run executes on the run's fiber tree, so no lock is required.
 *
 * The ambient `CurrentRunBudget` FiberRef carries the meter to call sites;
 * `Effect.locally` scopes it to the run's fiber subtree (child fibers inherit
 * it at fork time).
 */
import { Effect, FiberRef } from "effect";
import { EMPTY_COST_SUM, addCost } from "@reactive-agents/core";
import type { CostSum } from "@reactive-agents/core";
import { addKnown, contributedHalf } from "./utils/known-count.js";
import type { StrictBudgetRefusal } from "./loop/strict-call-budget.js";

/**
 * A single call's spend contribution, as reported by the provider.
 *
 * `tokens` and `cost` drive budget decisions. `inputTokens`, `outputTokens`
 * and `llmCalls` are accounting-only (reported on the run result, never read
 * by a budget guard). `llmCalls` defaults to 0 when omitted. An omitted half
 * on a spend with tokens means the provider did not split its count: it makes
 * the meter's half unknown (see `addKnown`), never adds a 0. A zero-token
 * spend has nothing to split and leaves the halves as they are.
 */
export interface RunBudgetSpend extends TokenSpend {
  readonly llmCalls?: number;
}

/**
 * The token spend of one or more LLM exchanges, without a call count. Every
 * result a direct LLM call produces (critique, synthesis, plan patch) carries
 * these fields, so its caller accounts the provider's split, not just the total.
 */
export interface TokenSpend {
  readonly tokens: number;
  /** Known USD cost. A lower bound when `costComplete` is false. Never NaN. */
  readonly cost: number;
  /**
   * `false` when at least one call in this spend had no known price (provider
   * usage without `estimatedCost`), so `cost` understates it. Absent = complete.
   */
  readonly costComplete?: boolean;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Cumulative prompt-cache read tokens across calls that reported them. */
  readonly cacheReadTokens?: number;
  /** Cumulative prompt-cache write tokens across calls that reported them. */
  readonly cacheWriteTokens?: number;
}

/** Spend of no LLM work. */
export const NO_TOKEN_SPEND: TokenSpend = { tokens: 0, cost: 0 };

/**
 * The cost fields of one call's spend from its reported `estimatedCost`
 * (core {@link addCost}): absent or non-finite = unknown price, so `cost: 0`
 * with `costComplete: false`, never a silent $0.
 */
export const callCost = (estimatedCost: number | undefined): Pick<TokenSpend, "cost" | "costComplete"> =>
  costFields(addCost(EMPTY_COST_SUM, estimatedCost));

/** {@link TokenSpend} cost fields from a core {@link CostSum}; `costComplete` only when false. */
const costFields = (sum: CostSum): Pick<TokenSpend, "cost" | "costComplete"> =>
  sum.complete ? { cost: sum.usd } : { cost: sum.usd, costComplete: false };

/** A spend's (or meter's) cost as a core {@link CostSum}; absent `costComplete` = complete. */
export const costSumOf = (s: { readonly cost: number; readonly costComplete?: boolean }): CostSum => ({
  usd: s.cost,
  complete: s.costComplete !== false,
});

/** Sum two cost readings that are each a (possibly partial) total. */
const addCostSums = (a: CostSum, b: CostSum): CostSum => {
  const sum = addCost(a, b.usd);
  return b.complete ? sum : { usd: sum.usd, complete: false };
};

/** The usage fields {@link usageSpend} reads (TokenUsage, or a partial stand-in). */
export interface UsageLike {
  readonly totalTokens?: number;
  readonly estimatedCost?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
}

/**
 * One LLM response's spend from its reported usage. A half the provider did
 * not report stays absent (unknown), never 0. Missing usage is no spend.
 * Usage without `estimatedCost` is an unknown price (`costComplete: false`).
 */
export const usageSpend = (usage: UsageLike | undefined): TokenSpend => ({
  tokens: usage?.totalTokens ?? 0,
  ...(usage === undefined ? { cost: 0 } : callCost(usage.estimatedCost)),
  ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
  ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
  ...(typeof usage?.cacheReadInputTokens === "number" ? { cacheReadTokens: usage.cacheReadInputTokens } : {}),
  ...(typeof usage?.cacheCreationInputTokens === "number" ? { cacheWriteTokens: usage.cacheCreationInputTokens } : {}),
});

/** Sum an optional cumulative count when either side reports a finite non-negative value. */
const addOptionalCount = (a: number | undefined, b: number | undefined): number | undefined => {
  const validA = typeof a === "number" && Number.isFinite(a) && a >= 0 ? a : undefined;
  const validB = typeof b === "number" && Number.isFinite(b) && b >= 0 ? b : undefined;
  if (validA === undefined && validB === undefined) return undefined;
  return (validA ?? 0) + (validB ?? 0);
};

/**
 * Sum two spends. Totals add; a half stays known only while both sides knew
 * it (`addKnown` / `contributedHalf`), so a zero-token side never unknowns it.
 */
export const addTokenSpend = (a: TokenSpend, b: TokenSpend): TokenSpend => {
  const inputTokens = addKnown(contributedHalf(a.inputTokens, a.tokens), contributedHalf(b.inputTokens, b.tokens));
  const outputTokens = addKnown(contributedHalf(a.outputTokens, a.tokens), contributedHalf(b.outputTokens, b.tokens));
  const cacheReadTokens = addOptionalCount(a.cacheReadTokens, b.cacheReadTokens);
  const cacheWriteTokens = addOptionalCount(a.cacheWriteTokens, b.cacheWriteTokens);
  return {
    tokens: a.tokens + b.tokens,
    ...costFields(addCostSums(costSumOf(a), costSumOf(b))),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
};

/** Only the {@link TokenSpend} fields of a result that carries them (drops content etc.). */
export const tokenSpendOf = (r: TokenSpend): TokenSpend => ({
  tokens: r.tokens,
  cost: r.cost,
  ...(r.costComplete === false ? { costComplete: false } : {}),
  ...(r.inputTokens !== undefined ? { inputTokens: r.inputTokens } : {}),
  ...(r.outputTokens !== undefined ? { outputTokens: r.outputTokens } : {}),
  ...(r.cacheReadTokens !== undefined ? { cacheReadTokens: r.cacheReadTokens } : {}),
  ...(r.cacheWriteTokens !== undefined ? { cacheWriteTokens: r.cacheWriteTokens } : {}),
});

/**
 * Mutable per-run accumulator. Deliberately a plain object: the Arbitrator's
 * `arbitrationContextFromState` is pure+sync and must read live spend without
 * an Effect. Fields are mutated in place by {@link addRunSpend}.
 *
 * `tokens` / `cost` are the budget-decision totals. `inputTokens`,
 * `outputTokens` and `llmCalls` are accounting-only, so the run result can
 * report them from the same source as `tokens`. They are optional so meters
 * built as literals (sub-agent roll-ups, tests) stay valid; a meter from
 * {@link makeRunBudgetMeter} starts them at 0. A half becomes `undefined`
 * (unknown) once any call left it unreported, and stays unknown for the run.
 */
export interface RunBudgetMeter {
  tokens: number;
  /** Known USD spend; a lower bound when `costComplete` is false. */
  cost: number;
  /**
   * Run-cost completeness: `false` once any metered call had no known price,
   * so `cost` understates the run's spend (core `CostSum.complete`). Sticky
   * for the run. Absent = complete (only `false` is ever written); read it
   * as a core `CostSum` with {@link costSumOf}.
   */
  costComplete?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Cumulative prompt-cache read tokens across metered calls that reported
   * them (`cacheReadInputTokens`); absent until one does.
   */
  cacheReadTokens?: number;
  /**
   * Cumulative prompt-cache write tokens across metered calls that reported
   * them (`cacheCreationInputTokens`); absent until one does.
   */
  cacheWriteTokens?: number;
  llmCalls?: number;
  /**
   * Set by the gateway's direct-call gate when a strict cost ceiling refused a
   * call a strategy made outside the kernel think step (there is no kernel
   * state to carry it). `budgetSignalOfState` reads it as an exceeded budget,
   * exactly like `state.meta.strictBudgetRefusal`.
   */
  strictRefusal?: StrictBudgetRefusal;
  /**
   * Set by {@link settleRunMeter} once the run's spend is reported. A settled
   * meter ignores further spend, so work after settlement (the forked debrief
   * synthesis) cannot change a total already copied onto the result.
   */
  settled?: boolean;
  /**
   * Wall-clock start of the run (ms since epoch). Set by
   * {@link makeRunBudgetMeter} together with `timeoutMs`, only when the run has
   * a time limit. Read by the resource meter (time left); no budget rule reads it.
   */
  startedAtMs?: number;
  /** The run's time limit in ms, when it has one (see `startedAtMs`). */
  timeoutMs?: number;
  /**
   * Prompt-cache read tokens of the most recent metered call whose usage
   * reported them (`cacheReadInputTokens`); absent until one does. Read by the
   * resource meter (cache hit / miss); not spend, so settlement ignores it.
   */
  lastCacheReadTokens?: number;
}

/**
 * Structural run-scoped budget limits. Mirrors the Arbitrator's `BudgetLimits`
 * but declared here to avoid an import cycle (run-budget.ts is imported by
 * kernel-state.ts and the runner; the arbitrator imports both). These are the
 * ORIGINAL run-scoped limits, NOT the per-kernel REDUCED limits a multi-kernel
 * strategy hands to a sub-kernel (see `withSpentBudget` in
 * `strategies/budget/remaining-budget.ts`).
 */
export interface RunBudgetLimits {
  readonly tokenLimit?: number;
  readonly costLimit?: number;
  readonly warningRatio?: number;
  /**
   * Strict cost ceiling (needs `costLimit`): each kernel think call is priced
   * BEFORE it starts (input estimate + `maxTokens` at the output rate), and so
   * is each direct strategy call, at the gateway (`gatewayComplete`). It is
   * lowered to fit the remaining allowance, or the run ends `budget_exceeded`.
   * Absent / false = the plain check (spend so far, up to one call over).
   * A refusal is sticky: once one is recorded (`state.meta.strictBudgetRefusal`
   * for a kernel call, `meter.strictRefusal` for a direct call), the next
   * iteration's pre-call check reads it as an exceeded budget and the run ends
   * `budget_exceeded`; a later call that would have fit does not clear it.
   * See `kernel/loop/strict-call-budget.ts`.
   */
  readonly strict?: boolean;
}

/**
 * Ambient run-scoped meter. `null` when no run has armed budgeting (e.g. a bare
 * kernel unit test, or a run with no `.withBudget()`); {@link addRunSpend} then
 * no-ops, so unmetered callers are byte-identical to before.
 */
export const CurrentRunBudget = FiberRef.unsafeMake<RunBudgetMeter | null>(null);

/**
 * Ambient run-scoped ORIGINAL budget limits, set alongside the meter by
 * {@link withRunBudgetMeter}. `null` when unarmed. The kernel runner seeds this
 * onto `state.meta.runBudgetLimits` so the Arbitrator compares run-total spend
 * against the RUN limit — never against a per-kernel reduced limit.
 */
export const CurrentRunBudgetLimits = FiberRef.unsafeMake<RunBudgetLimits | null>(null);

/**
 * Create a fresh zeroed meter. One per agent RUN. With `opts.timeoutMs` (a
 * finite number >= 0) the meter also records the run's start time and time
 * limit, which the resource meter reads as time left; without it the meter
 * carries neither field.
 */
export const makeRunBudgetMeter = (opts?: { readonly timeoutMs?: number }): RunBudgetMeter => ({
  tokens: 0,
  cost: 0,
  inputTokens: 0,
  outputTokens: 0,
  llmCalls: 0,
  ...(opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0
    ? { startedAtMs: Date.now(), timeoutMs: opts.timeoutMs }
    : {}),
});

/**
 * Record a call's prompt-cache read count on `meter` when its usage reports
 * one as a number; otherwise leave the last reading as it is. Synchronous, for
 * the same captured-meter call sites as {@link applyRunSpend}.
 */
export const noteCacheRead = (
  meter: RunBudgetMeter,
  usage: { readonly cacheReadInputTokens?: number } | undefined,
): void => {
  if (typeof usage?.cacheReadInputTokens === "number") meter.lastCacheReadTokens = usage.cacheReadInputTokens;
};

/**
 * Add one call's spend to `meter` in place. Synchronous, for call sites that
 * hold a captured meter reference (the stream finalizer, which may run on a
 * different fiber than the one that armed the meter). No-op once the meter is
 * settled ({@link settleRunMeter}).
 */
export const applyRunSpend = (meter: RunBudgetMeter, spend: RunBudgetSpend): void => {
  if (meter.settled === true) return;
  meter.tokens += spend.tokens;
  const cost = addCostSums(costSumOf(meter), costSumOf(spend));
  meter.cost = cost.usd;
  // Only `false` is ever written: absent = complete, so a meter (and the
  // spend snapshots spread from it) stay byte-identical on fully priced runs.
  if (!cost.complete) meter.costComplete = false;
  meter.inputTokens = addKnown(meter.inputTokens, contributedHalf(spend.inputTokens, spend.tokens));
  meter.outputTokens = addKnown(meter.outputTokens, contributedHalf(spend.outputTokens, spend.tokens));
  const cacheReadTokens = addOptionalCount(meter.cacheReadTokens, spend.cacheReadTokens);
  if (cacheReadTokens !== undefined) meter.cacheReadTokens = cacheReadTokens;
  const cacheWriteTokens = addOptionalCount(meter.cacheWriteTokens, spend.cacheWriteTokens);
  if (cacheWriteTokens !== undefined) meter.cacheWriteTokens = cacheWriteTokens;
  meter.llmCalls = (meter.llmCalls ?? 0) + (spend.llmCalls ?? 0);
};

/**
 * Mark `meter` settled: the run's spend has been reported, so every later
 * {@link applyRunSpend} / {@link addRunSpend} on it is a no-op. Call once, at
 * the point the run copies the meter's total onto its result. Idempotent.
 */
export const settleRunMeter = (meter: RunBudgetMeter): void => {
  meter.settled = true;
};

/** Whether {@link settleRunMeter} has been called on `meter`. */
export const isRunMeterSettled = (meter: RunBudgetMeter): boolean => meter.settled === true;

/**
 * Add one LLM call's spend to the ambient run meter. No-op when no meter is
 * armed or the meter is settled. Never fails.
 */
export const addRunSpend = (spend: RunBudgetSpend): Effect.Effect<void> =>
  Effect.gen(function* () {
    const meter = yield* FiberRef.get(CurrentRunBudget);
    if (meter) applyRunSpend(meter, spend);
  });

/**
 * Run `effect` with `meter` as the ambient run budget. The meter object is
 * shared by reference with every LLM call in the fiber subtree; it is mutated
 * in place, so the caller retains a live view of run spend after completion.
 *
 * `limits` are the ORIGINAL run-scoped budget limits (optional; defaults to
 * `null` = unarmed). They are carried on {@link CurrentRunBudgetLimits} so the
 * kernel runner can seed `state.meta.runBudgetLimits`, letting the Arbitrator
 * compare run-total spend against the run limit even when a strategy handed a
 * sub-kernel a REDUCED per-kernel limit.
 */
export const withRunBudgetMeter = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  meter: RunBudgetMeter,
  limits?: RunBudgetLimits,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.locally(CurrentRunBudget, meter),
    Effect.locally(CurrentRunBudgetLimits, limits ?? null),
  );
