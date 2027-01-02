/**
 * The decoding-seed field of {@link CompletionRequest}, kept in its own
 * module because `types.ts` is a size-pinned shell (scripts/check-file-size.sh).
 *
 * @see CompletionRequest — intersects this type
 */
export type CompletionSeed = {
  /**
   * Sampling seed for reproducible decoding (optional). Two requests with the
   * same seed, model, prompt and sampling parameters follow the same decoding
   * path where the provider supports it, so paired A/B runs differ only where
   * a mechanism changes the request.
   *
   * Best effort only: GPU kernels, batching and server-side model updates can
   * still make outputs differ. Omitted = the request on the wire is identical
   * to one without this field.
   *
   * Per-provider mapping: Ollama `options.seed`; OpenAI and its compatible
   * siblings (Groq, xAI) top-level `seed`. Anthropic, Gemini, LiteLLM and the
   * test provider ignore it.
   *
   * Absent here, the provider falls back to `LLMConfig.defaultSeed` (a
   * run-level seed); this field always wins over it.
   */
  readonly seed?: number;
  /**
   * How many leading `messages` are byte-identical to the previous call's
   * (the rest is the volatile request tail the caller rewrites each
   * iteration). A prompt-cache hint: the provider may place a cache boundary
   * after message `stableMessageCount - 1`, so the repeated prefix is read
   * from cache instead of rewritten.
   *
   * Absent, 0, or `>= messages.length` = no hint, and the request on the wire
   * is identical to one without this field. Counts request messages,
   * system-role messages included.
   *
   * Per-provider mapping: Anthropic puts an explicit `cache_control` on the
   * last content block of that message, in addition to its automatic
   * top-level one; Bedrock (Claude over InvokeModel) does the same with a
   * ttl-less marker. Every other provider ignores it.
   */
  readonly stableMessageCount?: number;
  /**
   * Optional response format hint for `complete()` (optional).
   *
   * - `"json"`: request provider-level JSON grammar enforcement where supported
   *   (Ollama sends `format: "json"` on `complete()`). Useful for utility calls
   *   (e.g. extract/classify) on small local models that otherwise emit prose.
   * - `"text"` or omitted: default plain-text behavior; no `format` key is sent
   *   on the wire.
   *
   * Other providers ignore this field.
   */
  readonly responseFormat?: "json" | "text";
};
