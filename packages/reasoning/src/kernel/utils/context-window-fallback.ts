/**
 * Context-window fallback for the ContextPressure gauge.
 *
 * Only Ollama's provider surfaces the exact resolved window
 * (`resolvedParams.contextWindow`). For hosted providers the framework's own
 * capability table is the next source. A model with no row resolves the
 * conservative capability fallback: that window is a guess, so it is returned
 * with `source: "estimated"` and readers that must not trust a guess filter on
 * the source ({@link resolveContextWindow} does).
 */
import { resolveCapability } from "@reactive-agents/llm-provider";
import type { ContextWindowSize } from "@reactive-agents/core";

/**
 * Resolve a TRUSTED context window for a call, in tokens.
 *
 * {@link resolveContextWindowSize} without the guessed (`estimated`) window: a
 * model with no capability row stays unknown here.
 *
 * @param userNumCtx - the window this agent declared (`.withModel({ numCtx })`).
 *   Passed per call to `resolveCapability`, so a fallback model id resolves a
 *   `source: "user"` row for this agent only; no process-wide registry row.
 * @returns window in tokens, or 0 when unknown or only estimated.
 */
export function resolveContextWindow(
  providerSet: number | undefined,
  provider: string | undefined,
  model: string | undefined,
  userNumCtx?: number,
): number {
  const size = resolveContextWindowSize(providerSet, provider, model, userNumCtx);
  return size === undefined || size.source === "estimated" ? 0 : size.tokens;
}

/**
 * The context window for a call with the input that won (context attribution
 * §8). Precedence: `provider` = the provider's own resolved window, then
 * `declared` = a user-declared row (`.withModel({ numCtx })`), then
 * `capability` = the framework's model row, then `estimated` = the
 * capability fallback window for a model with no row (a guess; render it as
 * unconfirmed). Ollama and an unknown provider never fall back: Ollama's real
 * `num_ctx` may differ from any table, so a missing reading stays missing.
 * Undefined when unknown.
 */
export function resolveContextWindowSize(
  providerSet: number | undefined,
  provider: string | undefined,
  model: string | undefined,
  userNumCtx?: number,
): ContextWindowSize | undefined {
  if (typeof providerSet === "number" && providerSet > 0) return { tokens: providerSet, source: "provider" };
  if (!provider || !model || provider === "ollama" || provider === "unknown") return undefined;
  try {
    const cap = resolveCapability(provider, model, { userNumCtx });
    if (cap.maxContextTokens <= 0) return undefined;
    const source = cap.source === "fallback" ? "estimated" : cap.source === "user" ? "declared" : "capability";
    return { tokens: cap.maxContextTokens, source };
  } catch {
    return undefined;
  }
}
