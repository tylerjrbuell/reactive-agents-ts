import { Schema } from "effect";

// ─── Schemas & Types ─────────────────────────────────────────────────────────

/** Event types eligible for declarative bot/outcome trigger chaining. */
export const ChainedTriggerEventTypeSchema = Schema.Literal(
  "run.completed",
  "run.failed",
  "decision.approved",
  "decision.rejected",
  "trigger.fired",
);

/** See {@link ChainedTriggerEventTypeSchema}. */
export type ChainedTriggerEventType = typeof ChainedTriggerEventTypeSchema.Type;

/** Run/evaluation verdict values used by chained trigger filters. */
export const ChainedTriggerVerdictSchema = Schema.Literal(
  "pass",
  "fail",
  "partial",
);

/** See {@link ChainedTriggerVerdictSchema}. */
export type ChainedTriggerVerdict = typeof ChainedTriggerVerdictSchema.Type;

/**
 * Declarative contract describing when a downstream automation should chain
 * off an upstream bot run, approval decision, or trigger firing.
 */
export const ChainedTriggerSchema = Schema.Struct({
  /** Required upstream event type to match. */
  on: ChainedTriggerEventTypeSchema,
  /** Optional filter restricting to a specific upstream bot ID. */
  sourceBotId: Schema.optional(Schema.String),
  /** Optional filter restricting to a specific verdict (`pass`/`fail`/`partial`). */
  verdict: Schema.optional(ChainedTriggerVerdictSchema),
  /** Optional filter restricting to a specific upstream trigger ID. */
  triggerId: Schema.optional(Schema.String),
});

/** See {@link ChainedTriggerSchema}. */
export type ChainedTrigger = typeof ChainedTriggerSchema.Type;

/** Upstream event evaluated against a {@link ChainedTrigger}. */
export const ChainedTriggerEventSchema = Schema.Struct({
  type: ChainedTriggerEventTypeSchema,
  sourceBotId: Schema.optional(Schema.String),
  verdict: Schema.optional(ChainedTriggerVerdictSchema),
  triggerId: Schema.optional(Schema.String),
  timestampMs: Schema.optional(Schema.Number),
  payload: Schema.optional(Schema.Unknown),
});

/** See {@link ChainedTriggerEventSchema}. */
export type ChainedTriggerEvent = typeof ChainedTriggerEventSchema.Type;

// ─── Pure Matcher ────────────────────────────────────────────────────────────

/**
 * Deterministically check whether an upstream {@link ChainedTriggerEvent}
 * satisfies all declared fields on a {@link ChainedTrigger} rule.
 * Omitted optional filters act as wildcards.
 */
export const matchesChainedTrigger = (
  rule: ChainedTrigger,
  event: ChainedTriggerEvent,
): boolean => {
  if (rule.on !== event.type) return false;
  if (rule.sourceBotId !== undefined && rule.sourceBotId !== event.sourceBotId) {
    return false;
  }
  if (rule.verdict !== undefined && rule.verdict !== event.verdict) {
    return false;
  }
  if (rule.triggerId !== undefined && rule.triggerId !== event.triggerId) {
    return false;
  }
  return true;
};
