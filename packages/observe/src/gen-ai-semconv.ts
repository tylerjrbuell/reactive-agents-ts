import type * as otelApi from "@opentelemetry/api";
import type { AgentEvent } from "@reactive-agents/core";

// ─── Pinned OpenTelemetry GenAI Semantic Conventions Version ───

/**
 * Pinned OpenTelemetry GenAI semantic conventions version emitted by
 * `@reactive-agents/observe`.
 *
 * OpenTelemetry's GenAI semantic conventions remain at **Development**
 * stability; pinning the version explicitly (and stamping
 * {@link GEN_AI_SEMCONV_SCHEMA_URL} on the tracer's instrumentation scope)
 * prevents silent dashboard and CI attribute churn when upstream specs evolve.
 */
export const GEN_AI_SEMCONV_VERSION = "1.40.0" as const;

/**
 * OpenTelemetry schema URL matching {@link GEN_AI_SEMCONV_VERSION}, stamped on
 * the instrumentation scope whenever `gen_ai.*` projection is enabled.
 */
export const GEN_AI_SEMCONV_SCHEMA_URL =
  `https://opentelemetry.io/schemas/${GEN_AI_SEMCONV_VERSION}` as const;

// ─── Operation Names & Attribute Keys ───

/**
 * Standard `gen_ai.operation.name` values emitted for Reactive Agents spans
 * (OpenTelemetry GenAI semantic conventions v1.40.0).
 */
export const GEN_AI_OPERATIONS = {
  CHAT: "chat",
  EXECUTE_TOOL: "execute_tool",
  INVOKE_AGENT: "invoke_agent",
} as const;

/** Union of `gen_ai.operation.name` values emitted by this package. */
export type GenAiOperationName =
  (typeof GEN_AI_OPERATIONS)[keyof typeof GEN_AI_OPERATIONS];

/**
 * Pinned OpenTelemetry GenAI semantic convention attribute keys
 * (v1.40.0). Kept in one module so future convention upgrades are a single,
 * auditable diff.
 */
export const GEN_AI_ATTRS = {
  OPERATION_NAME: "gen_ai.operation.name",
  PROVIDER_NAME: "gen_ai.provider.name",
  REQUEST_MODEL: "gen_ai.request.model",
  RESPONSE_MODEL: "gen_ai.response.model",
  REQUEST_MAX_TOKENS: "gen_ai.request.max_tokens",
  RESPONSE_FINISH_REASONS: "gen_ai.response.finish_reasons",
  USAGE_INPUT_TOKENS: "gen_ai.usage.input_tokens",
  USAGE_OUTPUT_TOKENS: "gen_ai.usage.output_tokens",
  USAGE_CACHE_READ_INPUT_TOKENS: "gen_ai.usage.cache_read.input_tokens",
  USAGE_CACHE_CREATION_INPUT_TOKENS: "gen_ai.usage.cache_creation.input_tokens",
  TOOL_NAME: "gen_ai.tool.name",
  TOOL_CALL_ID: "gen_ai.tool.call.id",
  AGENT_NAME: "gen_ai.agent.name",
  AGENT_ID: "gen_ai.agent.id",
} as const;

// ─── Provider Normalization ───

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  bedrock: "aws.bedrock",
  gemini: "gcp.gemini",
};

/**
 * Map a Reactive Agents provider label to the OpenTelemetry GenAI
 * `gen_ai.provider.name` well-known identifier (v1.40.0).
 *
 * Known cloud-qualified aliases (`bedrock` -> `aws.bedrock`,
 * `gemini` -> `gcp.gemini`) are normalized; all other provider identifiers
 * (`anthropic`, `openai`, `ollama`, `groq`, custom gateways, etc.) pass
 * through unchanged.
 *
 * @param provider - Provider identifier from an `AgentEvent`
 * @returns Normalized `gen_ai.provider.name` value
 */
export function normalizeGenAiProviderName(provider: string): string {
  return PROVIDER_ALIASES[provider] ?? provider;
}

// ─── Thin Event-to-GenAI Attribute Projections ───

/**
 * Project `AgentStarted` fields to `gen_ai.*` attributes for an
 * `invoke_agent` workflow span.
 *
 * @param event - `AgentStarted` event from the EventBus
 * @returns OpenTelemetry attributes dictionary
 */
export function projectAgentStartedGenAiAttrs(
  event: Extract<AgentEvent, { readonly _tag: "AgentStarted" }>,
): otelApi.Attributes {
  const agentName =
    event.agentDisplayName !== undefined && event.agentDisplayName.length > 0
      ? event.agentDisplayName
      : event.agentId;

  return {
    [GEN_AI_ATTRS.OPERATION_NAME]: GEN_AI_OPERATIONS.INVOKE_AGENT,
    [GEN_AI_ATTRS.PROVIDER_NAME]: normalizeGenAiProviderName(event.provider),
    [GEN_AI_ATTRS.REQUEST_MODEL]: event.model,
    [GEN_AI_ATTRS.AGENT_ID]: event.agentId,
    [GEN_AI_ATTRS.AGENT_NAME]: agentName,
  };
}

/**
 * Project `LLMRequestStarted` fields to `gen_ai.*` attributes for a `chat`
 * LLM span.
 *
 * @param event - `LLMRequestStarted` event from the EventBus
 * @returns OpenTelemetry attributes dictionary
 */
export function projectLLMStartedGenAiAttrs(
  event: Extract<AgentEvent, { readonly _tag: "LLMRequestStarted" }>,
): otelApi.Attributes {
  return {
    [GEN_AI_ATTRS.OPERATION_NAME]: GEN_AI_OPERATIONS.CHAT,
    [GEN_AI_ATTRS.PROVIDER_NAME]: normalizeGenAiProviderName(event.provider),
    [GEN_AI_ATTRS.REQUEST_MODEL]: event.model,
  };
}

/**
 * Project optional request/response metadata (`maxTokens`, `stopReason`) from
 * `LLMExchangeEmitted` onto an open `chat` LLM span. Unreported fields are
 * omitted rather than fabricated.
 *
 * @param event - `LLMExchangeEmitted` event from the EventBus
 * @returns OpenTelemetry attributes dictionary (may be empty)
 */
export function projectLLMExchangeGenAiAttrs(
  event: Extract<AgentEvent, { readonly _tag: "LLMExchangeEmitted" }>,
): otelApi.Attributes {
  const attrs: otelApi.Attributes = {};
  if (typeof event.maxTokens === "number") {
    attrs[GEN_AI_ATTRS.REQUEST_MAX_TOKENS] = event.maxTokens;
  }
  if (
    typeof event.response.stopReason === "string" &&
    event.response.stopReason.length > 0
  ) {
    attrs[GEN_AI_ATTRS.RESPONSE_FINISH_REASONS] = [event.response.stopReason];
  }
  return attrs;
}

/**
 * Project `LLMRequestCompleted` fields to `gen_ai.*` response and usage
 * attributes. Cache token attributes are emitted only when explicitly reported
 * by the provider (preserving explicit `0`, omitting when absent).
 *
 * @param event - `LLMRequestCompleted` event from the EventBus
 * @param tokensIn - Resolved input token count
 * @param tokensOut - Resolved output token count
 * @returns OpenTelemetry attributes dictionary
 */
export function projectLLMCompletedGenAiAttrs(
  event: Extract<AgentEvent, { readonly _tag: "LLMRequestCompleted" }>,
  tokensIn: number,
  tokensOut: number,
): otelApi.Attributes {
  const attrs: otelApi.Attributes = {
    [GEN_AI_ATTRS.RESPONSE_MODEL]: event.model,
    [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: tokensIn,
    [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: tokensOut,
  };
  if (typeof event.cacheReadTokensIn === "number") {
    attrs[GEN_AI_ATTRS.USAGE_CACHE_READ_INPUT_TOKENS] = event.cacheReadTokensIn;
  }
  if (typeof event.cacheCreationTokensIn === "number") {
    attrs[GEN_AI_ATTRS.USAGE_CACHE_CREATION_INPUT_TOKENS] =
      event.cacheCreationTokensIn;
  }
  return attrs;
}

/**
 * Project `ToolCallStarted` fields to `gen_ai.*` attributes for an
 * `execute_tool` span.
 *
 * @param event - `ToolCallStarted` event from the EventBus
 * @returns OpenTelemetry attributes dictionary
 */
export function projectToolStartedGenAiAttrs(
  event: Extract<AgentEvent, { readonly _tag: "ToolCallStarted" }>,
): otelApi.Attributes {
  return {
    [GEN_AI_ATTRS.OPERATION_NAME]: GEN_AI_OPERATIONS.EXECUTE_TOOL,
    [GEN_AI_ATTRS.TOOL_NAME]: event.toolName,
    [GEN_AI_ATTRS.TOOL_CALL_ID]: event.callId,
  };
}
