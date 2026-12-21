import { Schema } from "effect";
import { deepEqual } from "./precheck.js";

// ─── Schemas & Types ─────────────────────────────────────────────────────────

/** Supported comparison operators for {@link ThresholdWatchRuleSchema}. */
export const ThresholdWatchOperatorSchema = Schema.Literal(
  "lt",
  "lte",
  "gt",
  "gte",
  "eq",
  "neq",
  "changed",
);

/** See {@link ThresholdWatchOperatorSchema}. */
export type ThresholdWatchOperator = typeof ThresholdWatchOperatorSchema.Type;

/** Declarative rule for an edge-triggered metric threshold watcher. */
export const ThresholdWatchRuleSchema = Schema.Struct({
  /** Dot/bracket path identifying the metric being watched. */
  metricPath: Schema.String,
  /** Edge comparison operator. */
  operator: ThresholdWatchOperatorSchema,
  /** Threshold value for comparison operators (ignored for `"changed"`). */
  threshold: Schema.optional(
    Schema.Union(Schema.Number, Schema.String, Schema.Boolean),
  ),
  /**
   * Symmetric recovery deadband for numeric operators (`lt`/`lte`/`gt`/`gte`).
   * Prevents flapping when a metric hovers around the threshold.
   */
  hysteresis: Schema.optional(Schema.Number),
  /** Minimum interval (ms) between consecutive fires. */
  cooldownMs: Schema.optional(Schema.Number),
});

/** See {@link ThresholdWatchRuleSchema}. */
export type ThresholdWatchRule = typeof ThresholdWatchRuleSchema.Type;

/** Persisted state for an edge-triggered threshold watcher. */
export const ThresholdWatchStateSchema = Schema.Struct({
  active: Schema.Boolean,
  lastValue: Schema.optional(Schema.Unknown),
  lastFiredAtMs: Schema.optional(Schema.Number),
  initialized: Schema.optional(Schema.Boolean),
});

/** See {@link ThresholdWatchStateSchema}. */
export type ThresholdWatchState = typeof ThresholdWatchStateSchema.Type;

/** Edge transition classification returned by {@link evaluateThresholdWatch}. */
export const ThresholdWatchEdgeSchema = Schema.Literal(
  "none",
  "rising",
  "falling",
  "changed",
);

/** See {@link ThresholdWatchEdgeSchema}. */
export type ThresholdWatchEdge = typeof ThresholdWatchEdgeSchema.Type;

/** Output of a single pure {@link evaluateThresholdWatch} step. */
export const ThresholdWatchEvaluationSchema = Schema.Struct({
  fire: Schema.Boolean,
  edge: ThresholdWatchEdgeSchema,
  reason: Schema.String,
  nextState: ThresholdWatchStateSchema,
});

/** See {@link ThresholdWatchEvaluationSchema}. */
export type ThresholdWatchEvaluation = typeof ThresholdWatchEvaluationSchema.Type;

// ─── Pure State Machine ──────────────────────────────────────────────────────

const isCooldownElapsed = (
  lastFiredAtMs: number | undefined,
  cooldownMs: number | undefined,
  nowMs: number,
): boolean => {
  if (cooldownMs === undefined || cooldownMs <= 0) return true;
  if (lastFiredAtMs === undefined) return true;
  return nowMs - lastFiredAtMs >= cooldownMs;
};

const evaluateCondition = (
  rule: ThresholdWatchRule,
  wasActive: boolean,
  currentValue: unknown,
): boolean => {
  const hysteresis = Math.max(0, rule.hysteresis ?? 0);
  const { operator, threshold } = rule;

  if (operator === "eq") return deepEqual(currentValue, threshold);
  if (operator === "neq") return !deepEqual(currentValue, threshold);

  if (typeof currentValue !== "number" || typeof threshold !== "number") {
    return false;
  }

  switch (operator) {
    case "gt":
      return wasActive ? currentValue > threshold - hysteresis : currentValue > threshold;
    case "gte":
      return wasActive ? currentValue >= threshold - hysteresis : currentValue >= threshold;
    case "lt":
      return wasActive ? currentValue < threshold + hysteresis : currentValue < threshold;
    case "lte":
      return wasActive ? currentValue <= threshold + hysteresis : currentValue <= threshold;
    default:
      return false;
  }
};

/**
 * Pure edge-triggered state machine for threshold watching with hysteresis and cooldown.
 *
 * Fires ONLY on state transitions:
 * - Numeric / equality operators: rising edge (`inactive -> active`) when cooldown elapsed.
 * - `"changed"` operator: when the value differs from the prior observed value after initialization
 *   and cooldown has elapsed.
 *
 * Never fires repeatedly while a condition remains true.
 */
export const evaluateThresholdWatch = (
  rule: ThresholdWatchRule,
  prevState: ThresholdWatchState | undefined,
  currentValue: unknown,
  nowMs: number,
): ThresholdWatchEvaluation => {
  const baseState: ThresholdWatchState = prevState ?? {
    active: false,
    initialized: false,
  };

  // `"changed"` operator tracks value deltas without an active/inactive level.
  if (rule.operator === "changed") {
    if (!baseState.initialized) {
      return {
        fire: false,
        edge: "none",
        reason: "initialized",
        nextState: {
          active: false,
          initialized: true,
          lastValue: currentValue,
          ...(baseState.lastFiredAtMs !== undefined
            ? { lastFiredAtMs: baseState.lastFiredAtMs }
            : {}),
        },
      };
    }

    if (deepEqual(baseState.lastValue, currentValue)) {
      return {
        fire: false,
        edge: "none",
        reason: "unchanged",
        nextState: baseState,
      };
    }

    if (!isCooldownElapsed(baseState.lastFiredAtMs, rule.cooldownMs, nowMs)) {
      return {
        fire: false,
        edge: "none",
        reason: "cooldown",
        nextState: {
          ...baseState,
          lastValue: currentValue,
        },
      };
    }

    return {
      fire: true,
      edge: "changed",
      reason: "value-changed",
      nextState: {
        active: false,
        initialized: true,
        lastValue: currentValue,
        lastFiredAtMs: nowMs,
      },
    };
  }

  // Edge-triggered level operators (`lt`, `lte`, `gt`, `gte`, `eq`, `neq`).
  const isActive = evaluateCondition(rule, baseState.active, currentValue);

  if (!baseState.active && isActive) {
    if (!isCooldownElapsed(baseState.lastFiredAtMs, rule.cooldownMs, nowMs)) {
      return {
        fire: false,
        edge: "none",
        reason: "cooldown",
        nextState: {
          active: true,
          initialized: true,
          lastValue: currentValue,
          ...(baseState.lastFiredAtMs !== undefined
            ? { lastFiredAtMs: baseState.lastFiredAtMs }
            : {}),
        },
      };
    }

    return {
      fire: true,
      edge: "rising",
      reason: "threshold-crossed",
      nextState: {
        active: true,
        initialized: true,
        lastValue: currentValue,
        lastFiredAtMs: nowMs,
      },
    };
  }

  if (baseState.active && !isActive) {
    return {
      fire: false,
      edge: "falling",
      reason: "recovered",
      nextState: {
        active: false,
        initialized: true,
        lastValue: currentValue,
        ...(baseState.lastFiredAtMs !== undefined
          ? { lastFiredAtMs: baseState.lastFiredAtMs }
          : {}),
      },
    };
  }

  return {
    fire: false,
    edge: "none",
    reason: isActive ? "remained-active" : "remained-inactive",
    nextState: {
      active: isActive,
      initialized: true,
      lastValue: currentValue,
      ...(baseState.lastFiredAtMs !== undefined
        ? { lastFiredAtMs: baseState.lastFiredAtMs }
        : {}),
    },
  };
};
