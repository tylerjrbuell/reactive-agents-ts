// packages/llm-provider/src/params/stop-reason.ts
//
// Consolidation (architecture sweep 2026-07-07, 03-provider-model-params) —
// stopReason mapping was hand-rolled per provider as five near-identical
// ternary ladders (local complete + stream, anthropic, openai-compat,
// gemini, litellm). One table per provider dialect replaces them; the
// per-provider mappings below are transcribed EXACTLY from the original
// ladders (pinned by tests/params-stop-reason.test.ts) so no wire behavior
// changes.

import type { StopReason } from "../types.js";
import type { ToolCall } from "../tool-protocol.js";

/**
 * OpenAI Chat Completions `finish_reason` dialect — shared verbatim by
 * openai, groq, xai (all via makeOpenAICompatProvider) and litellm (proxies
 * the same dialect).
 */
const OPENAI_COMPAT_TOKENS: Readonly<Record<string, StopReason>> = {
  tool_calls: "tool_use",
  stop: "end_turn",
  length: "max_tokens",
};

const TOKEN_TABLES: Readonly<
  Record<string, Readonly<Record<string, StopReason>>>
> = {
  // Anthropic `stop_reason` is already canonical for the four values we map.
  anthropic: {
    end_turn: "end_turn",
    max_tokens: "max_tokens",
    stop_sequence: "stop_sequence",
    tool_use: "tool_use",
  },
  // Ollama `done_reason`.
  ollama: {
    stop: "end_turn",
    length: "max_tokens",
  },
  // Gemini deliberately maps NO tokens: the pre-consolidation mapper ignored
  // `finishReason` entirely — tool_use is decided from functionCalls at the
  // call site, and non-OK finishReasons (MAX_TOKENS, SAFETY,
  // UNEXPECTED_TOOL_CALL, …) with no content surface as explicit errors via
  // the empty-reply guard before mapping. MAX_TOKENS WITH content is
  // reported through CUT_OFF_TOKENS / resolveStopReason below.
  gemini: {},
  openai: OPENAI_COMPAT_TOKENS,
  groq: OPENAI_COMPAT_TOKENS,
  xai: OPENAI_COMPAT_TOKENS,
  litellm: OPENAI_COMPAT_TOKENS,
};

/**
 * Map a provider-native stop/finish token to the canonical {@link StopReason}.
 *
 * Constraint enforced: one table-driven mapping shared by every provider,
 * preserving each provider's exact pre-consolidation ladder. Unknown tokens,
 * unknown providers, and null/undefined tokens all degrade to `"end_turn"` —
 * the shared default of all five original ladders. Callers still own the
 * `hasToolCalls → "tool_use"` override where the original ladder had one
 * (local, openai-compat, gemini, litellm); Anthropic's ladder never had it.
 */
export function mapStopReason(
  providerToken: string | null | undefined,
  provider: string,
): StopReason {
  if (providerToken == null) return "end_turn";
  return TOKEN_TABLES[provider]?.[providerToken] ?? "end_turn";
}

/**
 * The stop reason to REPORT for diagnostics (structured attempt reports): the
 * canonical {@link StopReason} when the provider's table maps the token,
 * otherwise the raw provider token. Unlike {@link mapStopReason} it never
 * degrades an unknown token to `"end_turn"`, so a truncation the table does
 * not cover (Gemini `MAX_TOKENS`, Anthropic `refusal`) is not misreported as a
 * clean finish. `undefined` when the provider reported no token.
 */
export function reportedStopReason(
  providerToken: string | null | undefined,
  provider: string,
): string | undefined {
  if (providerToken == null || providerToken === "") return undefined;
  return TOKEN_TABLES[provider]?.[providerToken] ?? providerToken;
}

/**
 * The token each provider dialect sends when the reply was cut off because
 * the output budget ran out.
 */
const CUT_OFF_TOKENS: Readonly<Record<string, string>> = {
  anthropic: "max_tokens",
  ollama: "length",
  gemini: "MAX_TOKENS",
  openai: "length",
  groq: "length",
  xai: "length",
  litellm: "length",
};

/**
 * True when the provider says the reply was cut off at the output budget
 * (OpenAI-compatible and LiteLLM `length`, Anthropic `max_tokens`, Ollama
 * `length`, Gemini `MAX_TOKENS`). Unknown providers and absent tokens: false.
 */
export function isCutOff(
  providerToken: string | null | undefined,
  provider: string,
): boolean {
  return providerToken != null && CUT_OFF_TOKENS[provider] === providerToken;
}

/**
 * The {@link StopReason} for a finished reply. Rule: a provider cut-off
 * signal wins over tool calls. A reply cut off at the output budget is
 * `"max_tokens"` even when it carries tool calls, so callers can raise the
 * budget instead of running calls whose arguments were cut. Otherwise tool
 * calls mean `"tool_use"`, and everything else uses {@link mapStopReason}.
 *
 * Anthropic's mapper keeps {@link mapStopReason} alone: its `stop_reason` is
 * already canonical and it never had a tool-call override.
 */
export function resolveStopReason(
  providerToken: string | null | undefined,
  provider: string,
  hasToolCalls: boolean,
): StopReason {
  if (isCutOff(providerToken, provider)) return "max_tokens";
  if (hasToolCalls) return "tool_use";
  return mapStopReason(providerToken, provider);
}

const parsesWhole = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * Marks the partial tool call of a cut-off reply with `truncated: true`.
 *
 * Calls arrive in order, so only the LAST call of a reply cut off at the
 * output budget can be partial; earlier calls closed before the next began.
 * When the provider gave the last call's raw argument text and that text
 * parses as whole JSON, the call is complete and stays unmarked. Without raw
 * text (Anthropic, Gemini, Ollama hand over parsed objects) completeness
 * cannot be confirmed, so the last call is marked.
 *
 * @param toolCalls - the reply's tool calls, in order
 * @param stopReason - the reply's resolved stop reason; only `"max_tokens"` marks
 * @param lastRawArguments - the last call's raw argument text, when the provider sent text
 * @returns the same array when nothing is marked, otherwise a copy with the last call marked
 */
export function markCutOffToolCalls(
  toolCalls: readonly ToolCall[] | undefined,
  stopReason: StopReason,
  lastRawArguments?: string,
): readonly ToolCall[] | undefined {
  if (stopReason !== "max_tokens" || toolCalls === undefined || toolCalls.length === 0) {
    return toolCalls;
  }
  if (lastRawArguments !== undefined && parsesWhole(lastRawArguments)) return toolCalls;
  const last = toolCalls[toolCalls.length - 1]!;
  return [...toolCalls.slice(0, -1), { ...last, truncated: true }];
}
