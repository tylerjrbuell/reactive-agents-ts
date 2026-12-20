import type { Capability } from "../capability.js";
import { resolveCapability } from "../capability-resolver.js";
import type { LLMConfig } from "../llm-config.js";
import { clampOutputBudget } from "../params/output-budget.js";
import { emitToolUseDelta, emitToolUseStart } from "../streaming-helpers.js";
import { reserveThinkingBudget, resolveThinkingEnabled, buildAnthropicThinkingBody, anthropicRequestTemperature } from "../thinking/index.js";
import { resolveContentPolicy } from "../content-parts.js";
import type { LLMMessage, ToolDefinition } from "../types.js";
import type { StreamEvent } from "../types.js";
import type { AnthropicWireUsage } from "../price-book/price-usage.js";
import type { AnthropicRawResponse } from "./anthropic-response.js";
import {
  ANTHROPIC_INPUT_MODALITIES,
  applyStableBreakpoint,
  applySystemBreakpoint,
  toAnthropicMessages,
} from "./anthropic-messages.js";
import { anthropicToolChoiceField } from "./tool-choice.js";
import { anthropicCacheControl, toAnthropicTool } from "./anthropic.js";

// Bedrock Runtime (InvokeModel) wire for Anthropic Claude: the request body is
// the Anthropic Messages body with `anthropic_version` set and without `model`
// and `stream` (the model is in the URL path, streaming is a different
// endpoint). Message, tool and cache_control conversion is the Anthropic
// adapter's own.

/** `anthropic_version` Bedrock requires in every InvokeModel body. */
export const BEDROCK_ANTHROPIC_VERSION = "bedrock-2023-05-31";

const REGION_PREFIX = /^(?:us-gov|us|eu|apac|global|in|jp|au|ca)\./;

/**
 * The Anthropic API model id behind a Bedrock model id, or `undefined` when
 * the id is not a recognizable Claude id (an ARN, an application inference
 * profile). `us.anthropic.claude-sonnet-4-5-20250929-v1:0` ->
 * `claude-sonnet-4-5-20250929`; `anthropic.claude-haiku-4-5@20251001` ->
 * `claude-haiku-4-5-20251001`. Capability, thinking and adapter lookups key on
 * this id; PRICING does not (Bedrock bills regional profiles at their own
 * rate, so the price lookup keeps the full Bedrock id).
 */
export const bedrockAnthropicModelId = (bedrockId: string): string | undefined => {
  const bare = bedrockId.replace(REGION_PREFIX, "");
  if (!bare.startsWith("anthropic.claude-")) return undefined;
  return bare
    .slice("anthropic.".length)
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace("@", "-");
};

/**
 * Whether the bedrock provider can serve `bedrockId`: a Claude model id, or an
 * ARN (an inference profile whose family cannot be read from its name).
 * Non-Anthropic Bedrock models (Nova, Llama, ...) use other wire formats.
 */
export const isBedrockClaudeId = (bedrockId: string): boolean =>
  bedrockId.startsWith("arn:") || bedrockAnthropicModelId(bedrockId) !== undefined;

/** Capability of a Bedrock model: its Anthropic id's row, else the provisional hosted row. */
export const bedrockCapability = (bedrockId: string): Capability => {
  const canonical = bedrockAnthropicModelId(bedrockId);
  return canonical !== undefined ? resolveCapability("anthropic", canonical) : resolveCapability("bedrock", bedrockId);
};

/** Inputs for {@link buildBedrockBody}. */
export interface BedrockBodyInput {
  readonly model: string;
  readonly messages: readonly LLMMessage[];
  readonly systemPrompt?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly stopSequences?: readonly string[];
  readonly tools?: readonly ToolDefinition[];
  /** Request shape for `anthropicToolChoiceField` (forced tool calls). */
  readonly toolChoiceRequest?: Parameters<typeof anthropicToolChoiceField>[0];
  /** Per-call thinking preference (`undefined` = config). */
  readonly thinking?: boolean;
  /** Leading messages identical to the previous call (`request.stableMessageCount`). */
  readonly stableMessageCount?: number;
  /** Resolved prompt-cache TTL (`request.model.cacheTtl` > `config.anthropicCacheTtl`). */
  readonly cacheTtl?: "5m" | "1h";
  /** Extra body fields merged last (structured output's forced tool). */
  readonly extra?: Readonly<Record<string, unknown>>;
  /** Replace the converted messages (structured output's prefill path). */
  readonly wireMessages?: (converted: ReturnType<typeof toAnthropicMessages>["messages"]) => unknown[];
  readonly config: typeof LLMConfig.Service;
}

/** The body plus what the caller needs to emit degradation events and read the response. */
export interface BedrockBody {
  readonly body: Record<string, unknown>;
  readonly degraded: ReturnType<typeof toAnthropicMessages>["degraded"];
  readonly thinkEnabled: boolean;
  /** Anthropic id for adapter selection (the Bedrock id when it has no Anthropic form). */
  readonly adapterModel: string;
  /** The clamped `max_tokens` sent on the wire (answer plus thinking reserve). */
  readonly maxTokens: number;
}

/**
 * Build the InvokeModel JSON body. Automatic prompt caching is the same
 * top-level `cache_control` the Anthropic adapter sends; Bedrock documents it
 * for Claude models on InvokeModel (it uses one of the four checkpoint slots).
 * Explicit breakpoints (at most two more, so three of four slots): the last
 * stable message when `stableMessageCount` is set, and the system block only
 * when `config.cacheSystemPrompt` is on.
 */
export const buildBedrockBody = (input: BedrockBodyInput): BedrockBody => {
  const { config, model } = input;
  const adapterModel = bedrockAnthropicModelId(model) ?? model;
  const cap = bedrockCapability(model);
  const thinkEnabled = resolveThinkingEnabled(
    "anthropic",
    adapterModel,
    config.thinking,
    cap.supportsThinkingMode,
    input.thinking,
  );
  const answerBudget = input.maxTokens ?? config.defaultMaxTokens;
  const reserve = reserveThinkingBudget(answerBudget, cap.supportsThinkingMode, {
    ...(config.thinkingOptions ?? {}),
    enabled: thinkEnabled,
  });
  const wire = toAnthropicMessages(
    input.messages,
    resolveContentPolicy(ANTHROPIC_INPUT_MODALITIES, cap),
  );
  const maxTokens =
    clampOutputBudget(reserve !== undefined ? answerBudget + reserve : answerBudget, cap) ?? answerBudget;
  // Opt-in 1h TTL (`ttl: "1h"`). Default / "5m" omits `ttl` byte-for-byte
  // so 5m-only Bedrock models never reject the request with ValidationException.
  const cacheControl = anthropicCacheControl({
    anthropicCacheTtl: input.cacheTtl ?? config.anthropicCacheTtl,
  });
  // Explicit breakpoint on the last stable message (GH #355, #371): the
  // top-level one lands on the volatile tail.
  const stable = applyStableBreakpoint(input.messages, wire.messages, input.stableMessageCount, cacheControl);
  const system = applySystemBreakpoint(input.systemPrompt, config.cacheSystemPrompt, cacheControl);
  const body: Record<string, unknown> = {
    anthropic_version: BEDROCK_ANTHROPIC_VERSION,
    max_tokens: maxTokens,
    cache_control: cacheControl,
    ...(system !== undefined ? { system } : {}),
    messages: input.wireMessages ? input.wireMessages(stable) : stable,
    ...(input.stopSequences ? { stop_sequences: [...input.stopSequences] } : {}),
    ...(input.tools && input.tools.length > 0 ? { tools: input.tools.map((t) => toAnthropicTool(t)) } : {}),
    ...(input.toolChoiceRequest ? anthropicToolChoiceField(input.toolChoiceRequest) : {}),
    ...buildAnthropicThinkingBody(
      adapterModel,
      reserve,
      config.thinkingOptions?.effort,
      anthropicRequestTemperature(cap, input.temperature ?? config.defaultTemperature),
    ),
    ...(input.extra ?? {}),
  };
  return { body, degraded: wire.degraded, thinkEnabled, adapterModel, maxTokens };
};

// ─── Streaming: fold Anthropic stream events into a final message ───

type StreamBlock = { type: string; text: string; thinking: string; id?: string; name?: string; json: string };

/** Mutable accumulator for one streamed response. */
export interface BedrockStreamState {
  readonly blocks: Map<number, StreamBlock>;
  usage: AnthropicWireUsage;
  stopReason: string;
  model: string | undefined;
  thinking: string;
  /** True once `message_stop` arrived. */
  done: boolean;
}

/** A fresh accumulator. */
export const newStreamState = (): BedrockStreamState => ({
  blocks: new Map(),
  usage: { input_tokens: 0, output_tokens: 0 },
  stopReason: "end_turn",
  model: undefined,
  thinking: "",
  done: false,
});

type RawStreamEvent = {
  type?: string;
  index?: number;
  message?: { usage?: Partial<AnthropicWireUsage>; model?: string };
  usage?: Partial<AnthropicWireUsage>;
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string; stop_reason?: string };
  content_block?: { type?: string; id?: string; name?: string; text?: string };
};

const mergeUsage = (into: AnthropicWireUsage, from: Partial<AnthropicWireUsage> | undefined): AnthropicWireUsage =>
  from === undefined
    ? into
    : {
        ...into,
        ...Object.fromEntries(Object.entries(from).filter(([, v]) => v !== undefined && v !== null)),
      };

/** What a stream event asks the adapter to emit now. */
export interface FoldOptions {
  /** Emit thinking deltas (thinking is enabled for this call). */
  readonly thinking: boolean;
  /** Suppress live tool_use events (the adapter synthesizes them at the end). */
  readonly bufferToolCalls: boolean;
}

/**
 * Fold one Anthropic stream event (the JSON inside a Bedrock `chunk` frame)
 * into `state`, returning the `StreamEvent`s to emit immediately. Ordering
 * follows the raw events (start, then deltas), never helper events.
 */
export const foldStreamEvent = (state: BedrockStreamState, e: RawStreamEvent, opts: FoldOptions): StreamEvent[] => {
  const out: StreamEvent[] = [];
  const emit = { single: (ev: StreamEvent): void => void out.push(ev) };
  switch (e.type) {
    case "message_start":
      state.usage = mergeUsage(state.usage, e.message?.usage);
      state.model = e.message?.model ?? state.model;
      break;
    case "content_block_start": {
      const b = e.content_block;
      if (e.index === undefined || b === undefined) break;
      state.blocks.set(e.index, { type: b.type ?? "text", text: b.text ?? "", thinking: "", id: b.id, name: b.name, json: "" });
      if (!opts.bufferToolCalls && b.type === "tool_use" && b.id && b.name) emitToolUseStart(emit, b.id, b.name);
      break;
    }
    case "content_block_delta": {
      const d = e.delta;
      const block = e.index === undefined ? undefined : state.blocks.get(e.index);
      if (d === undefined) break;
      if (d.type === "text_delta" && d.text) {
        if (block) block.text += d.text;
        out.push({ type: "text_delta", text: d.text });
      } else if (d.type === "thinking_delta" && d.thinking) {
        if (block) block.thinking += d.thinking;
        state.thinking += d.thinking;
        if (opts.thinking) out.push({ type: "thinking_delta", thinking: d.thinking });
      } else if (d.type === "input_json_delta" && d.partial_json !== undefined) {
        if (block) block.json += d.partial_json;
        if (!opts.bufferToolCalls && d.partial_json) emitToolUseDelta(emit, d.partial_json);
      }
      break;
    }
    case "message_delta":
      state.usage = mergeUsage(state.usage, e.usage);
      if (e.delta?.stop_reason) state.stopReason = e.delta.stop_reason;
      break;
    case "message_stop":
      state.done = true;
      break;
    default:
      break;
  }
  return out;
};

/** The raw Messages response the stream assembled (same shape `complete()` gets). */
export const assembleStreamResponse = (state: BedrockStreamState, fallbackModel: string): AnthropicRawResponse => {
  const content: AnthropicRawResponse["content"] = [];
  for (const [, b] of [...state.blocks.entries()].sort((a, c) => a[0] - c[0])) {
    if (b.type === "text") content.push({ type: "text", text: b.text });
    else if (b.type === "tool_use" && b.id !== undefined && b.name !== undefined) {
      let input: unknown = {};
      try {
        input = b.json === "" ? {} : JSON.parse(b.json);
      } catch {
        input = {};
      }
      content.push({ type: "tool_use", id: b.id, name: b.name, input });
    }
  }
  return { content, stop_reason: state.stopReason, usage: state.usage, model: state.model ?? fallbackModel };
};
