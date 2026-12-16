import { LLMError, LLMOutputBudgetExhaustedError } from "../errors.js";

/** What an Anthropic-format response ended on with no content to return. */
export interface NonOkStop {
  readonly provider: "anthropic" | "bedrock";
  /** Whether the failed call was a `complete()` response or a `stream()`. */
  readonly via: "response" | "stream";
  readonly stopReason: "max_tokens" | "refusal";
  /** The output budget sent on the wire. */
  readonly maxTokens: number;
  /** Output tokens the provider reported spending. */
  readonly outputTokens: number;
}

const DISPLAY = { anthropic: "Anthropic", bedrock: "Bedrock" } as const;

/**
 * Error for an Anthropic-format stop that carries no text and no tool call.
 * An exhausted output budget is the typed, recoverable
 * {@link LLMOutputBudgetExhaustedError}; a refusal stays a generic `LLMError`.
 */
export const nonOkStopError = (stop: NonOkStop): LLMError | LLMOutputBudgetExhaustedError => {
  const head = `${DISPLAY[stop.provider]} ${stop.via} ended with stop_reason=${stop.stopReason} and no content.`;
  if (stop.stopReason === "max_tokens") {
    return new LLMOutputBudgetExhaustedError({
      provider: stop.provider,
      message: `${head} The output token budget was exhausted before any visible text was emitted — raise maxTokens.`,
      stopReason: "max_tokens",
      maxTokens: stop.maxTokens,
      outputTokens: stop.outputTokens,
    });
  }
  return new LLMError({ provider: stop.provider, message: `${head} The model declined to respond.` });
};
