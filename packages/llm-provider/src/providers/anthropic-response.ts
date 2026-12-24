import type { CompletionResponse, TokenUsage } from "../types.js";
import { selectAdapter } from "../adapter.js";
import { mapStopReason, markCutOffToolCalls } from "../params/stop-reason.js";
import { anthropicBillableUsage, costFields, type AnthropicWireUsage } from "../price-book/price-usage.js";
import type { PricingRegistry } from "../price-book/schema.js";

// Anthropic Messages response mapping, shared by the Anthropic adapter and the
// Bedrock adapter (same wire body; only the price-book provider differs).

/**
 * The TRUE prompt size for an Anthropic response: base input plus both cache
 * pools.
 *
 * Anthropic's `usage.input_tokens` counts only the UNCACHED remainder — the
 * cached prefix is reported separately as `cache_read_input_tokens` /
 * `cache_creation_input_tokens`. Reporting the remainder as `inputTokens` meant
 * that the better a run cached, the cheaper it appeared, and by an enormous
 * margin: a measured haiku run showed `in=6` on calls that carried ten tool
 * schemas and a full conversation, against `in=3746` on the same call shape
 * before the cache warmed.
 *
 * That is not a rounding error, it is a confound. Cost was already computed off
 * the correct total (the call sites had re-added the pools locally), so only the
 * TOKEN COUNTS were wrong — which is exactly what every harness-overhead
 * ablation in this repo compares. Any two arms that cache differently were being
 * compared on incomparable numbers; an arm whose prompt prefix is stable enough
 * to cache would read as multiples cheaper than one that churns its tool block,
 * independent of how much work either did.
 *
 * Cache hit/creation counts remain available separately as
 * `cacheReadInputTokens` / `cacheCreationInputTokens`, so a caller that wants
 * "X input tok (Y cached)" still can — it is now an explicit breakdown rather
 * than a silent subtraction.
 */
export function totalInputTokens(usage: {
  readonly input_tokens: number;
  readonly cache_read_input_tokens?: number | null;
  readonly cache_creation_input_tokens?: number | null;
  readonly cache_creation?: {
    readonly ephemeral_5m_input_tokens?: number | null;
    readonly ephemeral_1h_input_tokens?: number | null;
  } | null;
}): number {
  const cacheCreation =
    usage.cache_creation_input_tokens ??
    ((usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) +
      (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0));
  return (
    usage.input_tokens +
    (usage.cache_read_input_tokens ?? 0) +
    cacheCreation
  );
}

/** The subset of an Anthropic Messages response the adapters read. */
export type AnthropicRawResponse = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
    | { type: "tool_reference"; tool_name: string }
  >;
  stop_reason: string;
  usage: AnthropicWireUsage;
  model: string;
};

/**
 * Names of the tools Anthropic's tool search returned in a response, in order
 * (`<server>/<tool>` kept verbatim). `tool_reference` blocks appear at the top
 * level of `content` or nested inside a search-result block's `content` /
 * `tool_references`. They are pointers to tools to load, never calls: this is
 * the only place they are read, and nothing here yields a tool call.
 */
export const extractToolReferences = (content: unknown): readonly string[] => {
  const names: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    if ("type" in node && node.type === "tool_reference") {
      if ("tool_name" in node && typeof node.tool_name === "string") names.push(node.tool_name);
      return;
    }
    if ("content" in node) visit(node.content);
    if ("tool_references" in node) visit(node.tool_references);
  };
  visit(content);
  return names;
};

/**
 * Characters of extended-thinking text in a raw Messages response (`thinking`
 * blocks), or `undefined` when it has none. `redacted_thinking` blocks carry
 * no readable text and are not counted.
 */
export const anthropicThinkingChars = (raw: unknown): number | undefined => {
  if (typeof raw !== "object" || raw === null || !("content" in raw) || !Array.isArray(raw.content)) {
    return undefined;
  }
  let chars = 0;
  for (const block of raw.content) {
    if (
      typeof block === "object" && block !== null &&
      "type" in block && block.type === "thinking" &&
      "thinking" in block && typeof block.thinking === "string"
    ) {
      chars += block.thinking.length;
    }
  }
  return chars > 0 ? chars : undefined;
};

/**
 * Token usage of one Anthropic-format response, priced under `priceProvider`
 * (`"anthropic"` by default; `"bedrock"` for the Bedrock adapter).
 */
export const buildAnthropicTokenUsage = (
  wireUsage: AnthropicWireUsage,
  model: string,
  registry?: PricingRegistry,
  cacheTtl?: "5m" | "1h",
  priceProvider: string = "anthropic",
): TokenUsage => {
  const billable = anthropicBillableUsage(wireUsage, cacheTtl);
  const inputTokens = totalInputTokens(wireUsage);
  const hasCacheCreation =
    typeof wireUsage.cache_creation_input_tokens === "number" ||
    typeof wireUsage.cache_creation?.ephemeral_5m_input_tokens === "number" ||
    typeof wireUsage.cache_creation?.ephemeral_1h_input_tokens === "number";
  return {
    inputTokens,
    outputTokens: wireUsage.output_tokens,
    totalTokens: inputTokens + wireUsage.output_tokens,
    // Every billable pool at the model's own rate (PriceBook), honoring 5m vs 1h TTL.
    ...costFields(priceProvider, model, billable, registry),
    ...(hasCacheCreation
      ? {
          cacheCreationInputTokens: billable.cacheWrite5m + billable.cacheWrite1h,
          cacheCreation5mInputTokens: billable.cacheWrite5m,
          cacheCreation1hInputTokens: billable.cacheWrite1h,
        }
      : {}),
    ...(typeof wireUsage.cache_read_input_tokens === "number"
      ? { cacheReadInputTokens: wireUsage.cache_read_input_tokens }
      : {}),
  };
};

/**
 * Map a raw Anthropic Messages response to a `CompletionResponse`.
 *
 * @param priceProvider - PriceBook provider id the usage is priced under
 * @param adapterModel - id used for ProviderAdapter selection when it differs
 *   from the priced id (Bedrock ids map to the Anthropic id)
 */
export const mapAnthropicResponse = (
  response: AnthropicRawResponse,
  model: string,
  registry?: PricingRegistry,
  cacheTtl?: "5m" | "1h",
  priceProvider: string = "anthropic",
  adapterModel: string = model,
): CompletionResponse => {
  const textContent = response.content
    .filter(
      (b): b is { type: "text"; text: string } => b.type === "text",
    )
    .map((b) => b.text)
    .join("");

  // M12 Hook 1/7 — give the calibrated/tier ProviderAdapter first crack at
  // normalizing tool calls (e.g., stringified arguments, alternate field
  // names). When the adapter returns undefined or no calibration is
  // registered for `model`, fall through to the default Anthropic-shaped
  // extraction. Pattern mirrors local.ts:440-465.
  const { adapter: providerAdapter } = selectAdapter(
    { supportsToolCalling: true },
    "frontier",
    adapterModel,
  );
  const rawToolUseBlocks = response.content.filter(
    (
      b,
    ): b is {
      type: "tool_use";
      id: string;
      name: string;
      input: unknown;
    } => b.type === "tool_use",
  );
  const adapterParsed = providerAdapter.parseToolCalls?.(response, adapterModel);
  const toolCalls = adapterParsed
    ? adapterParsed.map((tc, i) => ({
        // Preserve the original Anthropic tool_use id when available — the
        // kernel uses it as a stable correlation key for tool_result echoing.
        // Only synthesize when the adapter introduced a tool call that the
        // raw response did not expose at the same index.
        id: rawToolUseBlocks[i]?.id ?? `anthropic-tc-${i}`,
        name: tc.name,
        input: tc.arguments,
      }))
    : rawToolUseBlocks.map((b) => ({
        id: b.id,
        name: b.name,
        input: b.input,
      }));

  // Shared table-driven mapping — the anthropic table passes the four
  // canonical stop_reason tokens through and degrades the rest to end_turn,
  // exactly like the original ladder (which had no hasToolCalls override).
  const stopReason = mapStopReason(response.stop_reason, "anthropic");

  const toolReferences = extractToolReferences(response.content);

  return {
    content: textContent,
    stopReason,
    usage: buildAnthropicTokenUsage(response.usage, model, registry, cacheTtl, priceProvider),
    model: response.model ?? model,
    // A max_tokens stop with a tool_use block: the last call may be cut.
    toolCalls: toolCalls.length > 0 ? markCutOffToolCalls(toolCalls, stopReason) : undefined,
    ...(toolReferences.length > 0 ? { toolReferences } : {}),
  };
};
