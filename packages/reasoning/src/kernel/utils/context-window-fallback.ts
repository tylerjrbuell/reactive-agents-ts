/**
 * Context-window fallback for the ContextPressure gauge.
 *
 * Only Ollama's provider surfaces the exact resolved window
 * (`resolvedParams.contextWindow`). For hosted providers the framework's own
 * capability table is the honest source: used only when a real row resolves
 * (`source !== "fallback"`), never a made-up window.
 */
import { resolveCapability } from "@reactive-agents/llm-provider";
import type { ContextWindowSize } from "@reactive-agents/core";

/**
 * Resolve the context window for a call.
 *
 * Provider-set window wins. Otherwise a non-Ollama provider with a real
 * capability row supplies `maxContextTokens`. Ollama is excluded: its real
 * `num_ctx` may differ from the table, so a missing reading stays missing.
 *
 * @param userNumCtx - the window this agent declared (`.withModel({ numCtx })`).
 *   Passed per call to `resolveCapability`, so a fallback model id resolves a
 *   `source: "user"` row for this agent only; no process-wide registry row.
 * @returns window in tokens, or 0 when unknown.
 */
export function resolveContextWindow(
  providerSet: number | undefined,
  provider: string | undefined,
  model: string | undefined,
  userNumCtx?: number,
): number {
  return resolveContextWindowSize(providerSet, provider, model, userNumCtx)?.tokens ?? 0;
}

/**
 * {@link resolveContextWindow} with the input that won (context attribution
 * §8): `provider` = the provider's own resolved window, `declared` = a
 * user-declared row (`.withModel({ numCtx })`), `capability` = the framework's
 * model row. Undefined when unknown.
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
    if (cap.source === "fallback" || cap.maxContextTokens <= 0) return undefined;
    return { tokens: cap.maxContextTokens, source: cap.source === "user" ? "declared" : "capability" };
  } catch {
    return undefined;
  }
}
