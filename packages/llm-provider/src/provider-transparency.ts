import { Schema } from "effect";

// ─── Provider transparency ───
//
// Facts the PROVIDER knows about one call that the caller cannot derive:
// the parameters it actually applied (`ResolvedParams`) and where its wall
// time went (`ProviderTimings`). Both ride on `CompletionResponse` and on the
// stream's `usage` event. Every field is optional: a provider fills what it
// measures and omits the rest (absent = unknown, never a measured 0).

/**
 * Effective parameters the PROVIDER actually resolved and applied for a call —
 * the provider-transparency mechanism. Downstream consumers (Cortex's
 * context-window gauge, the trace/diagnose layers) read these as ground truth
 * instead of re-deriving assumptions (e.g. recomputing num_ctx precedence, which
 * would drift from the provider). Each provider populates what it can; every
 * field is optional. Extend this struct rather than adding ad-hoc response fields.
 */
export const ResolvedParamsSchema = Schema.Struct({
  /**
   * The exact context window (in tokens) the provider used for this call. For
   * Ollama this is the resolved `options.num_ctx` (request override → explicit
   * config override → capability recommendation); for fixed-window providers it
   * is the model's context window. This — not the model's assumed max — is the
   * correct denominator for context-occupancy reporting.
   */
  contextWindow: Schema.optional(Schema.Number),
  /** The effective max-output-tokens cap the provider applied this call. */
  maxOutputTokens: Schema.optional(Schema.Number),
  /**
   * Whether switching thinking off took effect, as OBSERVED in this response.
   * Set only when the request asked for no thinking (`thinking: false`) and the
   * provider sent its off switch:
   *   - `true`: the response finished with no reasoning in it;
   *   - `false`: the model reasoned anyway (separate thinking channel, or a
   *     leading reasoning block in the content, which the provider moves to
   *     `thinking` so it never reaches the answer). The call cost thinking
   *     tokens; a harness mechanism that relies on the switch should not
   *     count on it for this model;
   *   - absent: not requested off, the provider does not report it, or the
   *     response hit the token cap before any reasoning could be recognized.
   * Decided from the response itself, never from the model's name. Ollama
   * reports it today; other providers leave it absent.
   */
  thinkingSuppressed: Schema.optional(Schema.Boolean),
});

/** @see ResolvedParamsSchema */
export type ResolvedParams = Schema.Schema.Type<typeof ResolvedParamsSchema>;

/**
 * Server-measured split of one call's wall time, in milliseconds. Lets an
 * efficiency analysis separate model load, prompt prefill and output decode
 * instead of reading one opaque duration. Provider-neutral: a provider sets
 * only the phases its API reports. Local servers that report durations
 * (e.g. Ollama's `load_duration` / `prompt_eval_duration` / `eval_duration`)
 * fill all four; hosted APIs that report none omit the whole struct.
 */
export const ProviderTimingsSchema = Schema.Struct({
  /** Time spent loading the model into memory before this call could run (cold start). */
  loadMs: Schema.optional(Schema.Number),
  /** Time spent evaluating the prompt (prefill), before the first output token. */
  prefillMs: Schema.optional(Schema.Number),
  /**
   * Prefill latency per prompt token (`prefillMs / promptEvalCount`, rounded to
   * 3 decimal places). Drops sharply on warm KV-cache hits vs. cold prefills.
   * Omitted when either prefill duration or prompt token count is missing or zero.
   */
  prefillMsPerToken: Schema.optional(Schema.Number),
  /** Time spent generating output tokens (decode), thinking tokens included. */
  decodeMs: Schema.optional(Schema.Number),
  /** Server-side total for the call; covers load, prefill, decode and server overhead. */
  totalMs: Schema.optional(Schema.Number),
});

/** @see ProviderTimingsSchema */
export type ProviderTimings = Schema.Schema.Type<typeof ProviderTimingsSchema>;
