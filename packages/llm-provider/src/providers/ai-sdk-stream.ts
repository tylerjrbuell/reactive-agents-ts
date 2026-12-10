import { Option } from "effect";
import { priceFor } from "../price-book/price-book.js";
import { priceUsage } from "../price-book/price-usage.js";
import type { PricingRegistry } from "../price-book/schema.js";
import { markCutOffToolCalls } from "../params/stop-reason.js";
import type { CompletionResponse, StopReason, StreamEvent, TokenUsage, ToolCall } from "../types.js";
import type {
  AiSdkContent,
  AiSdkFinishReason,
  AiSdkLanguageModel,
  AiSdkStreamPart,
  AiSdkUsage,
} from "./ai-sdk-messages.js";

// Vercel AI SDK `LanguageModelV2` bridge: result, usage and stream mapping.

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Map an AI SDK finish reason to an RA stop reason. A reply that carries tool
 * calls is `tool_use` whatever the model reported; `length` is `max_tokens`.
 */
export const toStopReason = (finish: AiSdkFinishReason | undefined, hasToolCalls: boolean): StopReason =>
  hasToolCalls ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";

/**
 * The price-book provider id for an AI SDK model: the part of
 * `model.provider` before the first dot (`"anthropic.messages"` → `anthropic`,
 * `"openai.chat"` → `openai`). Ids the book does not know (Bedrock, Azure)
 * price as unknown.
 */
const priceBookProvider = (model: AiSdkLanguageModel): string => model.provider.split(".")[0] ?? model.provider;

/**
 * Map AI SDK usage to RA token usage. Absent counts stay absent, never 0.
 * The cost is priced from the PriceBook (or user pricing) when it knows the
 * model; otherwise `priceSource: "unknown"` and no `estimatedCost`, so a run's
 * cost is reported incomplete rather than free. Calls that report cached input
 * tokens stay unpriced: AI SDK providers disagree on whether `inputTokens`
 * includes cache reads, so any split would be a guess.
 *
 * @param usage - usage from `doGenerate` or the stream's `finish` part
 * @param model - the AI SDK model that produced it
 * @param registry - user pricing, which wins over the PriceBook
 */
export const toTokenUsage = (
  usage: AiSdkUsage,
  model: AiSdkLanguageModel,
  registry?: PricingRegistry,
): TokenUsage => {
  const inputTokens = isCount(usage.inputTokens) ? usage.inputTokens : undefined;
  const outputTokens = isCount(usage.outputTokens) ? usage.outputTokens : undefined;
  const totalTokens = isCount(usage.totalTokens) && usage.totalTokens > 0
    ? usage.totalTokens
    : (inputTokens ?? 0) + (outputTokens ?? 0);
  const cached = isCount(usage.cachedInputTokens) ? usage.cachedInputTokens : undefined;
  const entry =
    inputTokens !== undefined && outputTokens !== undefined && !(cached !== undefined && cached > 0)
      ? Option.getOrUndefined(priceFor(priceBookProvider(model), model.modelId, registry))
      : undefined;
  const priced = priceUsage(
    {
      inputUncached: inputTokens ?? 0,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      inputAudio: 0,
      output: outputTokens ?? 0,
      outputAudio: 0,
      promptTokensForTier: inputTokens ?? 0,
      webSearchRequests: 0,
    },
    entry,
  );
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(priced.usd !== undefined ? { estimatedCost: priced.usd } : {}),
    priceSource: priced.priceSource,
    ...(cached !== undefined ? { cacheReadInputTokens: cached } : {}),
    ...(isCount(usage.reasoningTokens) ? { reasoningTokens: usage.reasoningTokens } : {}),
  };
};

/** True when the usage carries at least one real count (so a `usage` event is honest). */
export const hasUsage = (usage: AiSdkUsage): boolean =>
  isCount(usage.inputTokens) || isCount(usage.outputTokens) || isCount(usage.totalTokens);

/**
 * Parse an AI SDK tool-call `input` (a JSON string) into an RA tool call.
 * Unparseable input is kept as `{ raw }` so the healing pipeline sees it.
 */
export const toToolCall = (c: { readonly toolCallId: string; readonly toolName: string; readonly input: string }): ToolCall => {
  let input: unknown;
  try {
    input = c.input === "" ? {} : (JSON.parse(c.input) as unknown);
  } catch {
    input = { raw: c.input };
  }
  return { id: c.toolCallId, name: c.toolName, input };
};

const isToolCallPart = (
  p: { readonly type: string },
): p is { readonly type: "tool-call"; readonly toolCallId: string; readonly toolName: string; readonly input: string; readonly providerExecuted?: boolean } =>
  p.type === "tool-call";

/**
 * Map a `doGenerate` result to an RA completion. Text parts join in order;
 * reasoning parts become `thinking`; client tool calls pass through as native
 * calls (provider-executed calls are the provider's own, not RA's to run).
 */
export const toCompletionResponse = (
  result: {
    readonly content: readonly AiSdkContent[];
    readonly finishReason: AiSdkFinishReason;
    readonly usage: AiSdkUsage;
    readonly response?: { readonly modelId?: string };
  },
  model: AiSdkLanguageModel,
  registry?: PricingRegistry,
): CompletionResponse => {
  let content = "";
  let thinking = "";
  const calls: ToolCall[] = [];
  for (const part of result.content) {
    if (part.type === "text") content += (part as { readonly text: string }).text;
    else if (part.type === "reasoning") thinking += (part as { readonly text: string }).text;
    else if (isToolCallPart(part) && part.providerExecuted !== true) calls.push(toToolCall(part));
  }
  const stopReason = toStopReason(result.finishReason, calls.length > 0);
  return {
    content,
    stopReason,
    usage: toTokenUsage(result.usage, model, registry),
    model: result.response?.modelId ?? model.modelId,
    ...(thinking !== "" ? { thinking } : {}),
    ...(calls.length > 0 ? { toolCalls: markCutOffToolCalls(calls, stopReason) } : {}),
  };
};

/**
 * Map the parts of one `doStream` stream to RA stream events, in order: text
 * and thinking deltas as they arrive, a `tool_use_start` + `tool_use_delta`
 * pair per finished client tool call, then `content_complete`, then `usage`
 * when the model reported counts. The `tool-input-*` fragments are ignored:
 * RA's `tool_use_delta` carries no call id, so interleaved fragments of
 * parallel calls could not be told apart; the final `tool-call` part carries
 * the whole input. A stream `error` part comes back as `error` (the raw
 * provider error) for the caller to map and fail the stream with.
 */
export const makeStreamMapper = (
  model: AiSdkLanguageModel,
  registry?: PricingRegistry,
): {
  readonly push: (part: AiSdkStreamPart) => { readonly events: readonly StreamEvent[]; readonly error?: unknown };
  readonly finish: () => readonly StreamEvent[];
} => {
  let text = "";
  let thinking = "";
  let sawToolCall = false;
  let finishReason: AiSdkFinishReason | undefined;
  let usage: AiSdkUsage | undefined;
  return {
    push: (part) => {
      if (part.type === "text-delta") {
        const delta = (part as { readonly delta: string }).delta;
        if (delta === "") return { events: [] };
        text += delta;
        return { events: [{ type: "text_delta", text: delta }] };
      }
      if (part.type === "reasoning-delta") {
        const delta = (part as { readonly delta: string }).delta;
        if (delta === "") return { events: [] };
        thinking += delta;
        return { events: [{ type: "thinking_delta", thinking: delta }] };
      }
      if (isToolCallPart(part)) {
        if (part.providerExecuted === true) return { events: [] };
        sawToolCall = true;
        return {
          events: [
            { type: "tool_use_start", id: part.toolCallId, name: part.toolName },
            { type: "tool_use_delta", input: part.input },
          ],
        };
      }
      if (part.type === "finish") {
        const f = part as { readonly usage: AiSdkUsage; readonly finishReason: AiSdkFinishReason };
        finishReason = f.finishReason;
        usage = f.usage;
        return { events: [] };
      }
      if (part.type === "error") return { events: [], error: (part as { readonly error: unknown }).error };
      return { events: [] };
    },
    finish: () => [
      {
        type: "content_complete",
        content: text,
        ...(thinking !== "" ? { thinking } : {}),
        stopReason: toStopReason(finishReason, sawToolCall),
      },
      ...(usage !== undefined && hasUsage(usage)
        ? [{ type: "usage" as const, usage: toTokenUsage(usage, model, registry) }]
        : []),
    ],
  };
};
