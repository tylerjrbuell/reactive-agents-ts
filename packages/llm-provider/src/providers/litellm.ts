import { Effect, Layer, Stream, Schema, JSONSchema } from "effect";
import { LLMService } from "../llm-service.js";
import { LLMConfig } from "../llm-config.js";
import type { ProviderCapabilities } from "../capabilities.js";
import {
  LLMError,
  LLMTimeoutError,
} from "../errors.js";
import type { LLMErrors } from "../errors.js";
import { mapProviderError, resolveProviderApiKey } from "../provider-error.js";
import { runStructuredParseWithRetry } from "../structured-parse-retry.js";
import type {
  CompletionResponse,
  StreamEvent,
  LLMMessage,
  ToolDefinition,
  ToolCall,
} from "../types.js";
import {
  emitContentDegradations,
  resolveContentPolicy,
  type ContentPolicy,
  type DegradedPart,
} from "../content-parts.js";
import {
  LITELLM_INPUT_MODALITIES,
  mapOpenAIMessages,
  type OpenAIMessage,
} from "./openai-messages.js";
import { estimateTokenCount } from "../token-counter.js";
import { costFields, openAICompatBillableUsage, type OpenAICompatWireUsage } from "../price-book/price-usage.js";
import type { PricingRegistry } from "../price-book/schema.js";
import { retryStreamBeforeFirstEmission, withRetryAndTimeout } from "../retry.js";
import { abortableStreamAsync } from "../streaming-helpers.js";
import { selectAdapter } from "../adapter.js";
import { normalizeToolSchemaFor } from "../schema-utils.js";
import { createStreamToolCallAccumulator } from "../stream-tool-call-accumulator.js";
import { resolveCapability } from "../capability-resolver.js";
import { resolveThinkingEnabled, reserveThinkingBudget } from "../thinking/index.js";
import { buildTemperatureField, buildTokenField } from "./openai.js";
import { chatToolsRequireResponsesError, warnChatToolsReasoningDisabledOnce } from "./chat-tools-rules.js";
import { openAIToolChoiceField } from "./tool-choice.js";
import { isOpenAIMaxCompletionFamily } from "../capability.js";
import { providerFetch } from "./proxy-fetch.js";
import { resolveCloudTimeoutMs } from "../params/cloud-timeout.js";
import { markCutOffToolCalls, reportedStopReason, resolveStopReason } from "../params/stop-reason.js";

/**
 * Temperature field for the LiteLLM wire. Delegates to openai.ts
 * `buildTemperatureField`; additionally treats provider-prefixed OpenAI
 * reasoning ids (`openai/gpt-5-mini`, `azure/o3`) as the reasoning family,
 * since the litellm capability lookup does not apply the family rule.
 */
const litellmTemperatureField = (
  model: string,
  cap: { readonly requiresMaxCompletionTokens?: boolean },
  reserve: number | undefined,
  temperature: number,
): Record<string, unknown> =>
  buildTemperatureField(
    {
      requiresMaxCompletionTokens:
        cap.requiresMaxCompletionTokens === true ||
        isOpenAIMaxCompletionFamily(model.slice(model.lastIndexOf("/") + 1)),
    },
    reserve,
    temperature,
  );

/**
 * LiteLLM Provider — OpenAI-compatible adapter for LiteLLM proxy.
 *
 * LiteLLM is an enterprise model gateway that exposes 100+ LLM providers
 * (Anthropic, OpenAI, Azure, Bedrock, Vertex, etc.) via a single OpenAI-
 * compatible API endpoint.
 *
 * Configuration:
 *   LITELLM_BASE_URL=http://localhost:4000  (default)
 *   LITELLM_API_KEY=sk-...                  (optional, for auth)
 *
 * Model names use LiteLLM format: "provider/model"
 *   e.g. "anthropic/claude-3-5-sonnet-20241022", "openai/gpt-4o"
 */

// ─── Message Conversion (reuses OpenAI format) ───

/**
 * Convert messages to LiteLLM wire messages. LiteLLM speaks the OpenAI Chat
 * Completions format, so this is `mapOpenAIMessages` whole: same images,
 * tool-image relocation and degradation stubs, and assistant `tool_use`
 * blocks sent as `tool_calls`. Every `tool` message needs a matching
 * `tool_calls` id on the assistant turn before it; OpenAI-compatible
 * backends reject an orphan tool message (HTTP 400).
 *
 * @internal Exported for testing only
 */
export const toLiteLLMMessages = (
  input: readonly LLMMessage[],
  policy: ContentPolicy,
): { readonly messages: OpenAIMessage[]; readonly degraded: readonly DegradedPart[] } =>
  mapOpenAIMessages(input, policy);

/** @internal Exported for testing only */
export const toLiteLLMTool = (tool: ToolDefinition) => ({
  type: "function" as const,
  function: {
    name: tool.name,
    description: tool.description,
    parameters: normalizeToolSchemaFor(tool.name, tool.inputSchema),
  },
});

// ─── Response Types ───

type LiteLLMToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type LiteLLMRawResponse = {
  choices: Array<{
    message: {
      content: string | null;
      role: string;
      tool_calls?: LiteLLMToolCall[];
      // LiteLLM's standardized reasoning text for reasoning models (absent otherwise).
      reasoning_content?: string | null;
    };
    finish_reason: string;
  }>;
  usage: OpenAICompatWireUsage & {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    // LiteLLM normalizes prompt-caching token counts to this OpenAI-shaped
    // field for providers that support it (LiteLLM docs).
    prompt_tokens_details?: { cached_tokens?: number };
    // OpenAI-shaped hidden-reasoning breakdown (a SUBSET of completion_tokens).
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  model: string;
};

/**
 * The proxy's own cost for a call from the `x-litellm-response-cost` response
 * header (LiteLLM docs; not verified against a live proxy, 2026-11-19).
 *
 * @returns USD, or undefined when the header is absent or not a finite number >= 0
 */
export const parseLiteLLMResponseCost = (header: string | null | undefined): number | undefined => {
  if (header === null || header === undefined || header.trim() === "") return undefined;
  const usd = Number(header);
  return Number.isFinite(usd) && usd >= 0 ? usd : undefined;
};

const mapLiteLLMResponse = (
  response: LiteLLMRawResponse,
  model: string,
  registry?: PricingRegistry,
  /** Proxy-billed USD (`x-litellm-response-cost`), when the proxy sent it. */
  responseCost?: number,
): CompletionResponse => {
  const message = response.choices[0]?.message;
  const content = message?.content ?? "";
  const rawToolCalls = message?.tool_calls;
  const hasToolCalls = rawToolCalls && rawToolCalls.length > 0;

  // Shared rule: a cut-off ("length") wins over tool calls, then tool calls
  // mean tool_use, then the table mapping.
  const stopReason = resolveStopReason(response.choices[0]?.finish_reason, "litellm", hasToolCalls === true);

  // M12 Hook 1/7 — give the calibrated/tier ProviderAdapter first crack at
  // normalizing tool calls. LiteLLM proxies many providers; calibration is
  // looked up by `model` (e.g., "anthropic/claude-3-5-sonnet-..."), and
  // tier="unknown" since the proxied family is opaque from this layer.
  // Pattern mirrors local.ts:440-465.
  const { adapter: providerAdapter } = selectAdapter(
    { supportsToolCalling: true },
    "unknown",
    model,
  );
  const adapterParsed = hasToolCalls
    ? providerAdapter.parseToolCalls?.(response, model)
    : undefined;
  const toolCalls: ToolCall[] | undefined = adapterParsed
    ? adapterParsed.map((tc, i) => ({
        // Preserve original LiteLLM tool_call_id when present (kernel uses
        // it for tool_result correlation). Synthesize only when the adapter
        // introduced a tool call the raw response lacks at this index.
        id: rawToolCalls?.[i]?.id ?? `litellm-tc-${i}`,
        name: tc.name,
        input: tc.arguments,
      }))
    : hasToolCalls
    ? rawToolCalls.map((tc) => {
        let input: unknown;
        try {
          input = JSON.parse(tc.function.arguments);
        } catch {
          input = { raw: tc.function.arguments };
        }
        return { id: tc.id, name: tc.function.name, input };
      })
    : undefined;

  return {
    content,
    stopReason,
    usage: {
      // Absent half = unknown (undefined), never a measured 0.
      inputTokens: response.usage?.prompt_tokens,
      outputTokens: response.usage?.completion_tokens,
      // An absent total is not a measured 0: fall back to input+output.
      totalTokens:
        typeof response.usage?.total_tokens === "number" &&
        Number.isFinite(response.usage.total_tokens) &&
        response.usage.total_tokens > 0
          ? response.usage.total_tokens
          : (response.usage?.prompt_tokens ?? 0) + (response.usage?.completion_tokens ?? 0),
      // User pricing > proxy bill (header) > proxy /model/info rates > snapshot
      // (alias-aware: "openai/gpt-4o" prices as openai gpt-4o). Cached tokens
      // bill at the model's cache rate. No usage and no bill = unknown.
      ...(response.usage || responseCost !== undefined
        ? costFields("litellm", model, openAICompatBillableUsage(response.usage ?? {}), registry, responseCost)
        : { priceSource: "unknown" as const }),
      ...(typeof response.usage?.prompt_tokens_details?.cached_tokens === "number"
        ? { cacheReadInputTokens: response.usage.prompt_tokens_details.cached_tokens }
        : {}),
      ...(typeof response.usage?.completion_tokens_details?.reasoning_tokens === "number"
        ? { reasoningTokens: response.usage.completion_tokens_details.reasoning_tokens }
        : {}),
    },
    model: response.model ?? model,
    toolCalls: markCutOffToolCalls(toolCalls, stopReason, rawToolCalls?.at(-1)?.function.arguments),
  };
};

// ─── Fetch helper ───

/** POST to the proxy; returns the JSON body and the proxy-billed cost header. */
const liteLLMPost = async (
  baseURL: string,
  path: string,
  body: unknown,
  apiKey?: string,
  extraHeaders?: Record<string, string>,
  // Cancels the request when the calling fiber is interrupted.
  signal?: AbortSignal,
): Promise<{ readonly body: unknown; readonly responseCost: number | undefined }> => {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const res = await providerFetch(`${baseURL}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw Object.assign(
      new Error(`LiteLLM ${res.status}: ${text || res.statusText}`),
      { status: res.status },
    );
  }

  // `headers?.` tolerates minimal fetch doubles that omit headers.
  const responseCost = parseLiteLLMResponseCost(res.headers?.get?.("x-litellm-response-cost"));
  return { body: await res.json(), responseCost };
};

/** POST to the proxy; returns the JSON body only. */
const liteLLMFetch = async (
  ...args: Parameters<typeof liteLLMPost>
): Promise<unknown> => (await liteLLMPost(...args)).body;

// ─── LiteLLM Provider Layer ───

export const LiteLLMProviderLive = Layer.effect(
  LLMService,
  Effect.gen(function* () {
    const config = yield* LLMConfig;

    const baseURL =
      config.providerConfig?.baseUrl ??
      config.litellmBaseUrl ??
      process.env.LITELLM_BASE_URL ??
      "http://localhost:4000";
    // `.withProvider("litellm", { apiKey })` wins over LITELLM_API_KEY.
    const key = resolveProviderApiKey(
      config.providerConfig,
      config.litellmApiKey ?? process.env.LITELLM_API_KEY,
    );
    const apiKey = key.apiKey;
    const toEffectError = (error: unknown, model?: string): LLMErrors =>
      mapProviderError(error, "litellm", model, key.source);
    const extraHeaders = config.providerConfig?.headers ?? config.litellmHeaders;

    const defaultModel = config.defaultModel;

    return LLMService.of({
      complete: (request) => {
        // F4: one resolved binding drives BOTH Effect.timeout and the
        // timeoutMs restated in the error — the two can never drift.
        const timeoutMs = resolveCloudTimeoutMs(request, config);
        return Effect.gen(function* () {
          const model =
            typeof request.model === "string"
              ? request.model
              : request.model?.model ?? defaultModel;

          // F6: thinking + capability parity with openai.ts — LiteLLM speaks
          // the OpenAI dialect, so enablement resolves through the shared
          // tri-state resolver (gated on capability.supportsThinkingMode) and
          // the token field/reasoning_effort encoding reuses buildTokenField.
          // Unknown proxied models resolve to the fallback capability
          // (supportsThinkingMode=false) → thinking stays off, body unchanged.
          const cap = resolveCapability("litellm", model);
          const { messages, degraded } = toLiteLLMMessages(
            request.messages,
            resolveContentPolicy(LITELLM_INPUT_MODALITIES, cap),
          );
          yield* emitContentDegradations("litellm", model, degraded);
          if (request.systemPrompt) {
            messages.unshift({ role: "system", content: request.systemPrompt });
          }
          const answerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const thinkEnabled = resolveThinkingEnabled("litellm", model, config.thinking, cap.supportsThinkingMode, request.thinking);
          const reserve = reserveThinkingBudget(answerBudget, cap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: thinkEnabled,
          });
          const hasTools = request.tools !== undefined && request.tools.length > 0;
          // Parity with openai.ts: Responses-only proxied models fail before the
          // HTTP call, and tools-with-effort-none models get the same override.
          if (hasTools && cap.chatToolsRequireResponses === true) {
            return yield* Effect.fail(chatToolsRequireResponsesError("litellm", model));
          }
          if (hasTools && cap.chatToolsRequireNoReasoning === true && reserve !== undefined) {
            warnChatToolsReasoningDisabledOnce("litellm", model);
          }
          const tokenField = buildTokenField(cap, answerBudget, reserve, config.thinkingOptions?.effort ?? "medium", hasTools);

          const requestBody: Record<string, unknown> = {
            model,
            ...tokenField,
            // I1 parity (mirrors openai.ts): reasoning path (reserve set)
            // omits temperature; non-reasoning path keeps it.
            ...litellmTemperatureField(model, cap, reserve, request.temperature ?? config.defaultTemperature),
            messages,
            stop: request.stopSequences
              ? [...request.stopSequences]
              : undefined,
          };

          if (request.tools && request.tools.length > 0) {
            requestBody.tools = request.tools.map(toLiteLLMTool);
            Object.assign(requestBody, openAIToolChoiceField(request));
          }

          const response = yield* Effect.tryPromise({
            // `signal` fires when the fiber is interrupted, so the HTTP
            // request is cancelled instead of running on (and billing).
            try: (signal) =>
              liteLLMPost(baseURL, "/chat/completions", requestBody, apiKey, extraHeaders, signal),
            catch: (error) => toEffectError(error),
          });

          return mapLiteLLMResponse(
            response.body as LiteLLMRawResponse,
            model,
            config.pricingRegistry,
            response.responseCost,
          );
        }).pipe((effect) =>
          // G2 default is 120s (thinking/reasoning models exceed 30s); F4
          // makes it request/config-resolvable — see resolveCloudTimeoutMs.
          withRetryAndTimeout(effect, {
            timeoutMs,
            onTimeout: () =>
              new LLMTimeoutError({
                message: "LLM request timed out",
                provider: "litellm",
                timeoutMs,
              }),
          }),
        );
      },

      stream: (request) =>
        Effect.gen(function* () {
          const model =
            typeof request.model === "string"
              ? request.model
              : request.model?.model ?? defaultModel;

          // F6: thinking + capability parity — mirrors complete() above.
          const streamCap = resolveCapability("litellm", model);
          const streamAnswerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const streamThinkEnabled = resolveThinkingEnabled("litellm", model, config.thinking, streamCap.supportsThinkingMode, request.thinking);
          const streamReserve = reserveThinkingBudget(streamAnswerBudget, streamCap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: streamThinkEnabled,
          });
          const streamHasTools = request.tools !== undefined && request.tools.length > 0;
          // Parity with openai.ts stream(): fail before returning the stream.
          if (streamHasTools && streamCap.chatToolsRequireResponses === true) {
            return yield* Effect.fail(chatToolsRequireResponsesError("litellm", model));
          }
          if (streamHasTools && streamCap.chatToolsRequireNoReasoning === true && streamReserve !== undefined) {
            warnChatToolsReasoningDisabledOnce("litellm", model);
          }
          const streamTokenField = buildTokenField(streamCap, streamAnswerBudget, streamReserve, config.thinkingOptions?.effort ?? "medium", streamHasTools);
          const streamMapped = toLiteLLMMessages(
            request.messages,
            resolveContentPolicy(LITELLM_INPUT_MODALITIES, streamCap),
          );
          yield* emitContentDegradations("litellm", model, streamMapped.degraded);

          // Adapter selection up-front for tool_calls normalization. When
          // the adapter supplies parseToolCalls we SUPPRESS per-chunk
          // tool_use_* emissions and synthesize them at finish_reason from
          // the accumulated tool-call map. Pattern mirrors openai.ts
          // stream() — LiteLLM proxies OpenAI-compat dialect so the chunk
          // shape and lifecycle are identical. Tier="unknown" because the
          // proxied family is opaque from this layer; calibration lookup
          // happens by model name.
          const { adapter: streamAdapter } = selectAdapter(
            { supportsToolCalling: true },
            "unknown",
            model,
          );
          const useAdapterNormalization =
            typeof streamAdapter.parseToolCalls === "function";

          return retryStreamBeforeFirstEmission(abortableStreamAsync<StreamEvent, LLMErrors>((emit, signal) => {
            const doStream = async () => {
              try {
                const headers: Record<string, string> = {
                  "Content-Type": "application/json",
                  ...extraHeaders,
                };
                if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

                const messages = [...streamMapped.messages];
                if (request.systemPrompt) {
                  messages.unshift({
                    role: "system",
                    content: request.systemPrompt,
                  });
                }

                const streamBody: Record<string, unknown> = {
                  model,
                  ...streamTokenField,
                  // I1 parity: omit temperature on the reasoning path.
                  ...litellmTemperatureField(model, streamCap, streamReserve, request.temperature ?? config.defaultTemperature),
                  messages,
                  stream: true,
                  // OpenAI-compat: request usage on the final chunk so we
                  // can emit cost without a second roundtrip.
                  stream_options: { include_usage: true },
                };
                if (request.tools && request.tools.length > 0) {
                  streamBody.tools = request.tools.map(toLiteLLMTool);
                  Object.assign(streamBody, openAIToolChoiceField(request));
                }

                const res = await providerFetch(`${baseURL}/chat/completions`, {
                  method: "POST",
                  headers,
                  body: JSON.stringify(streamBody),
                  signal,
                });

                if (!res.ok || !res.body) {
                  throw new Error(`LiteLLM stream error: ${res.status}`);
                }

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = "";
                let fullContent = "";
                // Last finish_reason seen; content_complete goes out at [DONE].
                let lastFinishReason: string | undefined;
                // Shared streamed tool-call accumulator (per-index map +
                // adapter-normalized finish synthesis, single-shot guard
                // included). See stream-tool-call-accumulator.ts.
                const streamToolCalls = createStreamToolCallAccumulator({
                  emit,
                  useAdapterNormalization,
                  parseToolCalls: streamAdapter.parseToolCalls,
                  model,
                  providerShortId: "litellm",
                  getTextContent: () => fullContent,
                });
                let finalUsage:
                  | {
                      prompt_tokens: number;
                      completion_tokens: number;
                      prompt_tokens_details?: { cached_tokens?: number };
                      completion_tokens_details?: { reasoning_tokens?: number };
                    }
                  | undefined;

                while (true) {
                  const { done, value } = await reader.read();

                  let lines: string[];
                  if (done) {
                    // Body closed without [DONE]. A finish_reason means the
                    // reply was whole (some proxies drop the sentinel):
                    // complete through the [DONE] path. Without one the reply
                    // was cut: fail instead of leaving the consumer waiting.
                    if (!lastFinishReason) {
                      emit.fail(
                        new LLMError({
                          message:
                            "LiteLLM stream ended without [DONE] or a finish_reason; the reply is incomplete.",
                          provider: "litellm",
                          errorClass: "network",
                          retryable: true,
                        }),
                      );
                      return;
                    }
                    lines = [buffer, "data: [DONE]"];
                    buffer = "";
                  } else {
                    buffer += decoder.decode(value, { stream: true });
                    lines = buffer.split("\n");
                    buffer = lines.pop() ?? "";
                  }

                  for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    const data = trimmed.slice(5).trim();
                    if (data === "[DONE]") {
                      // Some proxies emit [DONE] without first sending a
                      // chunk with finish_reason. Synthesize tool calls
                      // defensively before closing (idempotent).
                      streamToolCalls.synthesize(lastFinishReason ?? "stop");
                      emit.single({
                        type: "content_complete",
                        content: fullContent,
                        // Same rule as complete(): a cut-off wins over tool calls.
                        stopReason: resolveStopReason(lastFinishReason, "litellm", streamToolCalls.size > 0),
                      });
                      // Usage only when the proxy sent it. Absent = not reported;
                      // a 0/0 event would present an unmeasured split as measured.
                      if (finalUsage) {
                        // Absent half = unknown (undefined), never a measured 0.
                        const inputTokens = finalUsage.prompt_tokens;
                        const outputTokens = finalUsage.completion_tokens;
                        emit.single({
                          type: "usage",
                          usage: {
                            inputTokens,
                            outputTokens,
                            totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
                            // No x-litellm-response-cost here: a stream's
                            // headers precede generation, so priced from usage.
                            ...costFields("litellm", model, openAICompatBillableUsage(finalUsage), config.pricingRegistry),
                            ...(typeof finalUsage.prompt_tokens_details?.cached_tokens === "number"
                              ? { cacheReadInputTokens: finalUsage.prompt_tokens_details.cached_tokens }
                              : {}),
                            ...(typeof finalUsage.completion_tokens_details?.reasoning_tokens === "number"
                              ? { reasoningTokens: finalUsage.completion_tokens_details.reasoning_tokens }
                              : {}),
                          },
                        });
                      }
                      emit.end();
                      return;
                    }

                    try {
                      const chunk = JSON.parse(data) as {
                        // Mid-stream proxy/upstream failure arrives as an
                        // `error` chunk with no `choices`.
                        error?: { message?: string } | string;
                        choices?: Array<{
                          delta: {
                            content?: string;
                            tool_calls?: Array<{
                              index: number;
                              id?: string;
                              function?: {
                                name?: string;
                                arguments?: string;
                              };
                            }>;
                          };
                          finish_reason?: string;
                        }>;
                        usage?: {
                          prompt_tokens: number;
                          completion_tokens: number;
                          prompt_tokens_details?: { cached_tokens?: number };
                        };
                      };

                      if (chunk.error) {
                        const detail =
                          typeof chunk.error === "string"
                            ? chunk.error
                            : (chunk.error.message ?? "unknown error");
                        emit.fail(
                          new LLMError({
                            message: `LiteLLM stream error chunk: ${detail}`,
                            provider: "litellm",
                          }),
                        );
                        return;
                      }

                      const choice = chunk.choices?.[0];
                      const delta = choice?.delta?.content;
                      if (delta) {
                        fullContent += delta;
                        emit.single({ type: "text_delta", text: delta });
                      }

                      // Accumulate tool call deltas. When adapter
                      // normalization is active we still accumulate (so we
                      // can synthesize at finish_reason) but the accumulator
                      // suppresses per-chunk emissions.
                      streamToolCalls.accumulate(choice?.delta?.tool_calls);

                      if (chunk.usage) {
                        finalUsage = chunk.usage;
                      }

                      if (choice?.finish_reason) {
                        lastFinishReason = choice.finish_reason;
                        streamToolCalls.synthesize(choice.finish_reason);
                      }
                    } catch {
                      // Skip invalid JSON chunks
                    }
                  }
                }
              } catch (error) {
                // Our own cancellation, not a provider fault.
                if (signal.aborted) return;
                // Hotfix 0.5-5: normalize stream errors (parity with complete()).
                emit.fail(toEffectError(error, model));
              }
            };
            void doStream();
          }));
        }),

      completeStructured: (request) =>
        Effect.gen(function* () {
          const schemaStr = JSON.stringify(
            JSONSchema.make(request.outputSchema),
            null,
            2,
          );

          const messagesWithFormat: LLMMessage[] = [
            ...request.messages,
            {
              role: "user" as const,
              content: `\nRespond with ONLY valid JSON matching this schema:\n${schemaStr}\n\nNo markdown, no code fences, just raw JSON.`,
            },
          ];

          // Loop-invariant: model + F6 thinking/capability chain (mirrors
          // complete() above) resolve once, not per parse attempt.
          const model =
            typeof request.model === "string"
              ? request.model
              : request.model?.model ?? defaultModel;
          const structuredCap = resolveCapability("litellm", model);
          const structuredAnswerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const structuredThinkEnabled = resolveThinkingEnabled("litellm", model, config.thinking, structuredCap.supportsThinkingMode, request.thinking);
          const structuredReserve = reserveThinkingBudget(structuredAnswerBudget, structuredCap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: structuredThinkEnabled,
          });
          const structuredTokenField = buildTokenField(structuredCap, structuredAnswerBudget, structuredReserve, config.thinkingOptions?.effort ?? "medium");

          return yield* runStructuredParseWithRetry({
            outputSchema: request.outputSchema,
            schemaStr,
            maxRetries: request.maxParseRetries ?? 2,
            runAttempt: ({ attempt, lastError }) =>
              Effect.gen(function* () {
                const msgs =
                  attempt === 0
                    ? messagesWithFormat
                    : [
                        ...messagesWithFormat,
                        {
                          role: "assistant" as const,
                          content: String(lastError),
                        },
                        {
                          role: "user" as const,
                          content: `That response was not valid JSON. The parse error was: ${String(lastError)}. Please try again with valid JSON only.`,
                        },
                      ];

                const wire = toLiteLLMMessages(msgs, resolveContentPolicy(LITELLM_INPUT_MODALITIES, structuredCap));
                yield* emitContentDegradations("litellm", model, wire.degraded);
                const completeResult = yield* Effect.tryPromise({
                  try: (signal) =>
                    liteLLMPost(
                      baseURL,
                      "/chat/completions",
                      {
                        model,
                        ...structuredTokenField,
                        // I1 parity: omit temperature on the reasoning path.
                        ...litellmTemperatureField(model, structuredCap, structuredReserve, request.temperature ?? config.defaultTemperature),
                        messages: wire.messages,
                      },
                      apiKey,
                      extraHeaders,
                      signal,
                    ),
                  catch: (error) => toEffectError(error),
                });

                const raw = completeResult.body as LiteLLMRawResponse;
                const mapped = mapLiteLLMResponse(raw, model, config.pricingRegistry, completeResult.responseCost);
                // Thinking size from `reasoning_content` when the proxied model returns it.
                const reasoning = raw.choices[0]?.message?.reasoning_content;
                const stopReason = reportedStopReason(raw.choices[0]?.finish_reason, "litellm");
                return {
                  content: mapped.content,
                  usage: mapped.usage,
                  ...(stopReason !== undefined ? { stopReason } : {}),
                  ...(typeof reasoning === "string" && reasoning.length > 0 ? { thinkingChars: reasoning.length } : {}),
                };
              }),
          });
        }),

      embed: (texts, model) =>
        Effect.tryPromise({
          try: async () => {
            const embeddingModel =
              model ?? config.embeddingConfig.model;
            const batchSize = config.embeddingConfig.batchSize ?? 100;
            const results: number[][] = [];

            for (let i = 0; i < texts.length; i += batchSize) {
              const batch = texts.slice(i, i + batchSize);
              const response = (await liteLLMFetch(
                baseURL,
                "/embeddings",
                {
                  model: embeddingModel,
                  input: [...batch],
                  dimensions: config.embeddingConfig.dimensions,
                },
                apiKey,
                extraHeaders,
              )) as { data: Array<{ embedding: number[] }> };

              results.push(
                ...response.data.map((d) => d.embedding),
              );
            }

            return results;
          },
          catch: (error) =>
            new LLMError({
              message: `Embedding failed: ${error}`,
              provider: "litellm",
              cause: error,
            }),
        }),

      countTokens: (messages) =>
        Effect.gen(function* () {
          return yield* estimateTokenCount(messages);
        }),

      getModelConfig: () =>
        Effect.succeed({
          provider: "litellm" as const,
          model: defaultModel,
        }),

      getStructuredOutputCapabilities: () =>
        Effect.succeed({
          nativeJsonMode: false,
          jsonSchemaEnforcement: false,
          prefillSupport: false,
          grammarConstraints: false,
        }),

      capabilities: () =>
        Effect.succeed({
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsStructuredOutput: true,
          supportsLogprobs: false,
          inputModalities: LITELLM_INPUT_MODALITIES,
        } satisfies ProviderCapabilities),
    });
  }),
);
