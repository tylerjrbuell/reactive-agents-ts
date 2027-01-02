import { createHash } from "node:crypto";
import type { LLMProvider } from "../types.js";

/**
 * Derive a deterministic OpenAI `prompt_cache_key` from the stable prefix
 * inputs (`model`, `systemPrompt`, and ordered tool names).
 *
 * Format: `"ra_" + sha256(model + "\0" + systemPrompt + "\0" + toolNames).slice(0, 32)`.
 */
export function deriveOpenAIPromptCacheKey(
  model: string,
  systemPrompt: string | undefined,
  tools: readonly { readonly name: string }[] | undefined,
): string {
  const toolNames = (tools ?? []).map((t) => t.name).join(",");
  const hash = createHash("sha256")
    .update(`${model}\0${systemPrompt ?? ""}\0${toolNames}`)
    .digest("hex")
    .slice(0, 32);
  return `ra_${hash}`;
}

/**
 * Resolve the spreadable `{ prompt_cache_key }` wire field for an OpenAI-family
 * request.
 *
 * - Non-`"openai"` OpenAI-compatible providers (Groq, xAI, DeepSeek, etc.)
 *   never receive `prompt_cache_key` (many reject unknown top-level fields).
 * - For `providerName === "openai"`:
 *   - `explicitKey === ""` explicitly opts out (field omitted).
 *   - Non-empty `explicitKey` overrides verbatim.
 *   - `explicitKey === undefined` auto-derives a stable key from
 *     `(model, systemPrompt, toolNames)`.
 */
export function resolveOpenAIPromptCacheKeyField(params: {
  readonly providerName: LLMProvider;
  readonly explicitKey: string | undefined;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly tools?: readonly { readonly name: string }[];
}): { readonly prompt_cache_key: string } | Record<string, never> {
  if (params.providerName !== "openai") return {};
  if (params.explicitKey === "") return {};
  if (params.explicitKey !== undefined) {
    return { prompt_cache_key: params.explicitKey };
  }
  return {
    prompt_cache_key: deriveOpenAIPromptCacheKey(
      params.model,
      params.systemPrompt,
      params.tools,
    ),
  };
}
