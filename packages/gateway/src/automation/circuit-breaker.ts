import { Effect, Ref, Schema } from "effect";

// ─── Constants ───────────────────────────────────────────────────────────────

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ─── Schemas & Types ─────────────────────────────────────────────────────────

/** Policy governing per-automation failure trips, rate caps, and spend caps. */
export const AutomationCircuitPolicySchema = Schema.Struct({
  /** Number of consecutive failures before auto-tripping to `"open"`. */
  maxConsecutiveFailures: Schema.Number,
  /** Optional sliding-window cap on runs executed within the last hour. */
  maxRunsPerHour: Schema.optional(Schema.Number),
  /** Optional sliding-window cap on runs executed within the last 24 hours. */
  maxRunsPerDay: Schema.optional(Schema.Number),
  /** Optional sliding-window cap on USD spend accrued within the last 24 hours. */
  maxDailyCostUsd: Schema.optional(Schema.Number),
});

/** See {@link AutomationCircuitPolicySchema}. */
export type AutomationCircuitPolicy = typeof AutomationCircuitPolicySchema.Type;

/** Circuit breaker state (`"closed"` = running normally, `"open"` = paused). */
export const CircuitStateSchema = Schema.Literal("closed", "open");

/** See {@link CircuitStateSchema}. */
export type CircuitState = typeof CircuitStateSchema.Type;

/** Structured reason explaining why a circuit breaker tripped to `"open"`. */
export const CircuitTripReasonSchema = Schema.Literal(
  "consecutive-failures",
  "hourly-rate-cap",
  "daily-rate-cap",
  "daily-cost-cap",
);

/** See {@link CircuitTripReasonSchema}. */
export type CircuitTripReason = typeof CircuitTripReasonSchema.Type;

/** Result/snapshot returned by {@link AutomationCircuitBreaker} checks. */
export const CircuitCheckResultSchema = Schema.Struct({
  allowed: Schema.Boolean,
  state: CircuitStateSchema,
  tripReason: Schema.optional(CircuitTripReasonSchema),
  detail: Schema.optional(Schema.String),
  consecutiveFailures: Schema.Number,
  runsLastHour: Schema.Number,
  runsLastDay: Schema.Number,
  dailyCostUsd: Schema.Number,
});

/** See {@link CircuitCheckResultSchema}. */
export type CircuitCheckResult = typeof CircuitCheckResultSchema.Type;

/** Ref-backed per-automation circuit breaker and rate/cost cap guard. */
export interface AutomationCircuitBreaker {
  readonly checkAllowed: (
    nowMsOverride?: number,
  ) => Effect.Effect<CircuitCheckResult, never>;
  readonly recordSuccess: (
    costUsd?: number,
    nowMsOverride?: number,
  ) => Effect.Effect<CircuitCheckResult, never>;
  readonly recordFailure: (
    costUsd?: number,
    nowMsOverride?: number,
  ) => Effect.Effect<CircuitCheckResult, never>;
  readonly reset: () => Effect.Effect<void, never>;
  readonly snapshot: (
    nowMsOverride?: number,
  ) => Effect.Effect<CircuitCheckResult, never>;
}

// ─── Internal State Helpers ──────────────────────────────────────────────────

interface CostEntry {
  readonly timestampMs: number;
  readonly costUsd: number;
}

interface BreakerState {
  readonly state: CircuitState;
  readonly tripReason?: CircuitTripReason;
  readonly detail?: string;
  readonly consecutiveFailures: number;
  readonly runTimestampsMs: readonly number[];
  readonly costEntries: readonly CostEntry[];
}

const initialState: BreakerState = {
  state: "closed",
  consecutiveFailures: 0,
  runTimestampsMs: [],
  costEntries: [],
};

const pruneState = (state: BreakerState, nowMs: number): BreakerState => {
  const dayCutoff = nowMs - DAY_MS;
  return {
    ...state,
    runTimestampsMs: state.runTimestampsMs.filter((ts) => ts >= dayCutoff),
    costEntries: state.costEntries.filter((entry) => entry.timestampMs >= dayCutoff),
  };
};

const computeMetrics = (state: BreakerState, nowMs: number) => {
  const hourCutoff = nowMs - HOUR_MS;
  const runsLastHour = state.runTimestampsMs.filter((ts) => ts >= hourCutoff).length;
  const runsLastDay = state.runTimestampsMs.length;
  const dailyCostUsd = state.costEntries.reduce((sum, entry) => sum + entry.costUsd, 0);
  return { runsLastHour, runsLastDay, dailyCostUsd };
};

const evaluateTrip = (
  policy: AutomationCircuitPolicy,
  state: BreakerState,
  nowMs: number,
): BreakerState => {
  // Consecutive-failure trips remain open until an explicit reset().
  if (state.state === "open" && state.tripReason === "consecutive-failures") {
    return state;
  }

  const base: BreakerState =
    state.state === "open"
      ? {
          state: "closed",
          consecutiveFailures: state.consecutiveFailures,
          runTimestampsMs: state.runTimestampsMs,
          costEntries: state.costEntries,
        }
      : state;

  if (base.consecutiveFailures >= policy.maxConsecutiveFailures) {
    return {
      ...base,
      state: "open",
      tripReason: "consecutive-failures",
      detail: `Consecutive failures (${base.consecutiveFailures}) reached cap (${policy.maxConsecutiveFailures})`,
    };
  }

  const metrics = computeMetrics(base, nowMs);

  if (policy.maxRunsPerHour !== undefined && metrics.runsLastHour >= policy.maxRunsPerHour) {
    return {
      ...base,
      state: "open",
      tripReason: "hourly-rate-cap",
      detail: `Runs in last hour (${metrics.runsLastHour}) reached cap (${policy.maxRunsPerHour})`,
    };
  }

  if (policy.maxRunsPerDay !== undefined && metrics.runsLastDay >= policy.maxRunsPerDay) {
    return {
      ...base,
      state: "open",
      tripReason: "daily-rate-cap",
      detail: `Runs in last 24h (${metrics.runsLastDay}) reached cap (${policy.maxRunsPerDay})`,
    };
  }

  if (policy.maxDailyCostUsd !== undefined && metrics.dailyCostUsd >= policy.maxDailyCostUsd) {
    return {
      ...base,
      state: "open",
      tripReason: "daily-cost-cap",
      detail: `Daily spend ($${metrics.dailyCostUsd.toFixed(4)}) reached cap ($${policy.maxDailyCostUsd.toFixed(4)})`,
    };
  }

  return base;
};

const toResult = (state: BreakerState, nowMs: number): CircuitCheckResult => {
  const metrics = computeMetrics(state, nowMs);
  return {
    allowed: state.state === "closed",
    state: state.state,
    ...(state.tripReason !== undefined ? { tripReason: state.tripReason } : {}),
    ...(state.detail !== undefined ? { detail: state.detail } : {}),
    consecutiveFailures: state.consecutiveFailures,
    runsLastHour: metrics.runsLastHour,
    runsLastDay: metrics.runsLastDay,
    dailyCostUsd: metrics.dailyCostUsd,
  };
};

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Create a deterministic, Effect `Ref`-backed {@link AutomationCircuitBreaker}.
 * Tracks consecutive failures, sliding-window run counts (1h / 24h), and 24h spend,
 * auto-tripping to `"open"` when any configured limit is reached.
 */
export const makeAutomationCircuitBreaker = (
  policy: AutomationCircuitPolicy,
  options?: { readonly nowMs?: () => number },
): Effect.Effect<AutomationCircuitBreaker, never> => {
  const nowMs = options?.nowMs ?? (() => Date.now());

  return Effect.gen(function* () {
    const ref = yield* Ref.make<BreakerState>(initialState);

    const checkAllowed = (
      nowMsOverride?: number,
    ): Effect.Effect<CircuitCheckResult, never> =>
      Effect.suspend(() => {
        const ts = nowMsOverride ?? nowMs();
        return Ref.modify(ref, (state) => {
          const pruned = pruneState(state, ts);
          const next = evaluateTrip(policy, pruned, ts);
          return [toResult(next, ts), next];
        });
      });

    const recordSuccess = (
      costUsd?: number,
      nowMsOverride?: number,
    ): Effect.Effect<CircuitCheckResult, never> =>
      Effect.suspend(() => {
        const ts = nowMsOverride ?? nowMs();
        return Ref.modify(ref, (state) => {
          const pruned = pruneState(state, ts);
          const nextCostEntries =
            costUsd !== undefined && costUsd > 0
              ? [...pruned.costEntries, { timestampMs: ts, costUsd }]
              : pruned.costEntries;
          const updated: BreakerState = {
            ...pruned,
            consecutiveFailures: 0,
            runTimestampsMs: [...pruned.runTimestampsMs, ts],
            costEntries: nextCostEntries,
          };
          const next = evaluateTrip(policy, updated, ts);
          return [toResult(next, ts), next];
        });
      });

    const recordFailure = (
      costUsd?: number,
      nowMsOverride?: number,
    ): Effect.Effect<CircuitCheckResult, never> =>
      Effect.suspend(() => {
        const ts = nowMsOverride ?? nowMs();
        return Ref.modify(ref, (state) => {
          const pruned = pruneState(state, ts);
          const nextCostEntries =
            costUsd !== undefined && costUsd > 0
              ? [...pruned.costEntries, { timestampMs: ts, costUsd }]
              : pruned.costEntries;
          const updated: BreakerState = {
            ...pruned,
            consecutiveFailures: pruned.consecutiveFailures + 1,
            runTimestampsMs: [...pruned.runTimestampsMs, ts],
            costEntries: nextCostEntries,
          };
          const next = evaluateTrip(policy, updated, ts);
          return [toResult(next, ts), next];
        });
      });

    const reset = (): Effect.Effect<void, never> => Ref.set(ref, initialState);

    const snapshot = (
      nowMsOverride?: number,
    ): Effect.Effect<CircuitCheckResult, never> =>
      Effect.suspend(() => {
        const ts = nowMsOverride ?? nowMs();
        return Ref.get(ref).pipe(
          Effect.map((state) => toResult(pruneState(state, ts), ts)),
        );
      });

    return { checkAllowed, recordSuccess, recordFailure, reset, snapshot };
  });
};
