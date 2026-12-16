// packages/trace/src/cause-subcause.ts
//
// Structural provider failure class -> provider-error sub-cause lookup, split out
// of `cause.ts` (file-size gate).

/**
 * Structural provider failure class -> sub-cause. Mirrors the closed
 * `LLMErrorClass` set (`packages/llm-provider/src/error-class.ts`); trace does
 * not depend on llm-provider, so the set is copied, not imported. `unknown` is
 * left out on purpose: it says nothing, so the tag and text tables still run.
 * A value outside this set in an `errorClass` field is an error `_tag`.
 */
const ERROR_CLASS_SUBCAUSE: Readonly<Record<string, string>> = {
  rate_limit: "rate",
  token_rate_exceeded: "token-rate-exceeded",
  context_overflow: "context-overflow",
  request_too_large: "request-too-large",
  malformed_output: "malformed-output",
  invalid_param: "invalid-param",
  tool_schema_invalid: "tool-schema-invalid",
  auth: "auth",
  model_not_found: "model-not-found",
  timeout: "timeout",
  network: "network",
  provider_5xx: "provider-5xx",
  content_filter: "content-filter",
  // Kernel-recorded (not an `LLMErrorClass`; `OUTPUT_BUDGET_EXHAUSTED_CLASS` in
  // reasoning `kernel/utils/llm-failure.ts`): the provider stopped at max_tokens
  // before any visible content, after the one budget escalation was spent.
  "output-budget-exhausted": "output-budget-exhausted",
};

/** Sub-cause for a structural error class, or `undefined` when it is not one. */
export const subCauseOfClass = (c: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(ERROR_CLASS_SUBCAUSE, c) ? ERROR_CLASS_SUBCAUSE[c] : undefined;
