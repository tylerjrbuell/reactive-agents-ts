/**
 * Server-measured split of one LLM call's wall time, in milliseconds.
 *
 * Lets an efficiency analysis separate model load, prompt prefill and output
 * decode instead of reading one opaque duration. Provider-neutral: a provider
 * sets only the parts its API reports. Local servers that report durations
 * (Ollama's `load_duration` / `prompt_eval_duration` / `eval_duration`) fill
 * all four; hosted APIs that report none omit the whole struct.
 *
 * Lives in `core` for the same reason as `StructuredAttemptReport`:
 * `llm-provider` measures it (its `ProviderTimings` schema type is
 * structurally identical and assignable to this one), the reasoning kernel's
 * observable wrapper reads it, and `core`'s `LLMExchangeEmitted` plus
 * `trace`'s `llm-exchange` record it. Named `...Report` so it does not clash
 * with `llm-provider`'s `ProviderTimings` export in packages that re-export
 * both.
 */
export type ProviderTimingsReport = {
  /** Time spent loading the model into memory before this call could run (cold start). Absent when the provider does not report it. */
  readonly loadMs?: number;
  /** Time spent evaluating the prompt (prefill), before the first output token. Absent when the provider does not report it. */
  readonly prefillMs?: number;
  /** Time spent generating output tokens (decode), thinking tokens included. Absent when the provider does not report it. */
  readonly decodeMs?: number;
  /** Server-side total for the call: load, prefill, decode and server overhead. Absent when the provider does not report it. */
  readonly totalMs?: number;
};
