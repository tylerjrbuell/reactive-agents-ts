import { Effect, Schema } from "effect";
import type { EventBusLike, GatewayEvent } from "./types.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Canonical sentinel token an agent returns to signal a deliberate silent completion
 * (no outbound reply should be posted to channels or users).
 */
export const NO_REPLY_TOKEN = "NO_REPLY" as const;

/** Machine-readable suppression reason recorded on silent completions. */
export const NO_REPLY_REASON = "no_reply" as const;

/** Policy identifier emitted on `ProactiveActionSuppressed` events for silent completions. */
export const NO_REPLY_POLICY = "no-reply-silence" as const;

// ─── Schemas & Types ─────────────────────────────────────────────────────────

/**
 * Configuration for the `NO_REPLY` silent-completion protocol.
 *
 * When `enabled` is true (default), an agent output whose trimmed text matches `token`
 * verbatim is suppressed from outbound delivery and recorded as a silent completion.
 */
export const SilenceConfigSchema = Schema.Struct({
  /** Enable silent-completion suppression. Default: true. */
  enabled: Schema.optionalWith(Schema.Boolean, { default: () => true }),
  /** Exact trimmed sentinel token that triggers suppression. Default: `"NO_REPLY"`. */
  token: Schema.optionalWith(Schema.String, { default: () => NO_REPLY_TOKEN }),
});

/** Resolved silence configuration with defaults applied. */
export type SilenceConfig = typeof SilenceConfigSchema.Type;

/** Caller-provided silence configuration (fields optional). */
export type SilenceConfigInput = Schema.Schema.Encoded<typeof SilenceConfigSchema>;

/** Typed outcome when an agent output was suppressed by the silence protocol. */
export const SilentOutputSchema = Schema.Struct({
  suppressed: Schema.Literal(NO_REPLY_REASON),
  token: Schema.String,
});

/** See {@link SilentOutputSchema}. */
export type SilentOutput = typeof SilentOutputSchema.Type;

/** Typed outcome when an agent output should be delivered normally. */
export const DeliverableOutputSchema = Schema.Struct({
  suppressed: Schema.Literal(false),
  output: Schema.String,
});

/** See {@link DeliverableOutputSchema}. */
export type DeliverableOutput = typeof DeliverableOutputSchema.Type;

/** Discriminated result of classifying an execution output for outbound dispatch. */
export const OutputDispatchResultSchema = Schema.Union(
  SilentOutputSchema,
  DeliverableOutputSchema,
);

/** See {@link OutputDispatchResultSchema}. */
export type OutputDispatchResult = typeof OutputDispatchResultSchema.Type;

/**
 * Structured `ProactiveActionSuppressed` event emitted when an agent completes silently.
 * Matches `@reactive-agents/core`'s `PlatformAgentEvent` variant field-for-field.
 */
export const SilentCompletionEventSchema = Schema.Struct({
  _tag: Schema.Literal("ProactiveActionSuppressed"),
  agentId: Schema.String,
  source: Schema.String,
  reason: Schema.Literal(NO_REPLY_REASON),
  policy: Schema.Literal(NO_REPLY_POLICY),
  eventId: Schema.String,
  timestamp: Schema.Number,
});

/** See {@link SilentCompletionEventSchema}. */
export type SilentCompletionEvent = typeof SilentCompletionEventSchema.Type;

// ─── Resolution & Classification ─────────────────────────────────────────────

/**
 * Resolve optional or shorthand (`false`) silence configuration into concrete defaults.
 *
 * @param config - Optional silence config object or `false` to opt out
 * @returns Normalized {@link SilenceConfig}
 */
export const resolveSilenceConfig = (
  config?: SilenceConfigInput | false,
): SilenceConfig => {
  if (config === false) {
    return { enabled: false, token: NO_REPLY_TOKEN };
  }
  return {
    enabled: config?.enabled ?? true,
    token: config?.token ?? NO_REPLY_TOKEN,
  };
};

/**
 * Check whether an agent output is an exact silent-completion sentinel (`NO_REPLY`).
 *
 * Matches ONLY when `text.trim() === token.trim()` (case-sensitive). Real prose that
 * merely mentions `NO_REPLY` (e.g. `"I will not reply with NO_REPLY"`) always returns
 * `false`. Empty or whitespace-only outputs and blank custom tokens never match.
 *
 * @param text - Candidate agent output text
 * @param config - Optional silence config override or `false` to disable
 * @returns `true` if outbound delivery should be suppressed as silent completion
 */
export const isSilentOutput = (
  text: string | null | undefined,
  config?: SilenceConfigInput | false,
): boolean => {
  const resolved = resolveSilenceConfig(config);
  if (!resolved.enabled) return false;
  if (typeof text !== "string") return false;
  const token = resolved.token.trim();
  if (token.length === 0) return false;
  return text.trim() === token;
};

/**
 * Classify an agent execution output as either suppressed (`suppressed: "no_reply"`)
 * or deliverable (`suppressed: false`).
 *
 * @param output - Raw output string returned by the agent
 * @param config - Optional silence config override or `false` to disable
 * @returns Typed {@link OutputDispatchResult}
 */
export const classifyOutput = (
  output: string,
  config?: SilenceConfigInput | false,
): OutputDispatchResult => {
  const resolved = resolveSilenceConfig(config);
  if (isSilentOutput(output, resolved)) {
    return {
      suppressed: NO_REPLY_REASON,
      token: resolved.token.trim(),
    };
  }
  return {
    suppressed: false,
    output,
  };
};

// ─── Observable Event Construction & Dispatch ────────────────────────────────

/**
 * Build the structured `ProactiveActionSuppressed` EventBus payload for a silent completion.
 *
 * @param params - Event correlation fields (agentId, source, eventId, optional timestamp)
 * @returns Structured {@link SilentCompletionEvent} ready for `EventBus.publish`
 */
export const makeSilentCompletionEvent = (params: {
  readonly agentId?: string;
  readonly source: string;
  readonly eventId: string;
  readonly timestamp?: number;
}): SilentCompletionEvent => ({
  _tag: "ProactiveActionSuppressed",
  agentId: params.agentId ?? "unknown",
  source: params.source,
  reason: NO_REPLY_REASON,
  policy: NO_REPLY_POLICY,
  eventId: params.eventId,
  timestamp: params.timestamp ?? Date.now(),
});

/**
 * Evaluate an event's execution output against the `NO_REPLY` silence protocol and,
 * when suppressed, emit a structured `ProactiveActionSuppressed` event on `options.bus`.
 *
 * @param event - Originating gateway event metadata (`id`, `source`, optional `agentId`)
 * @param output - Raw output string produced by the agent
 * @param options - Optional EventBus and silence configuration
 * @returns Effect yielding the typed {@link OutputDispatchResult}
 */
export const dispatchGatewayOutput = (
  event: Pick<GatewayEvent, "id" | "source" | "agentId">,
  output: string,
  options?: {
    readonly bus?: EventBusLike;
    readonly silence?: SilenceConfigInput | false;
  },
): Effect.Effect<OutputDispatchResult, never> =>
  Effect.gen(function* () {
    const result = classifyOutput(output, options?.silence);
    if (result.suppressed === NO_REPLY_REASON && options?.bus) {
      yield* options.bus.publish(
        makeSilentCompletionEvent({
          agentId: event.agentId,
          source: event.source,
          eventId: event.id,
        }),
      );
    }
    return result;
  });
