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
};
