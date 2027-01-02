import { Effect, Layer, Stream, Schema, JSONSchema } from "effect";
import { LLMService } from "../llm-service.js";
import { LLMConfig } from "../llm-config.js";
import type { ProviderCapabilities } from "../capabilities.js";
import {
  LLMError,
  LLMTimeoutError,
} from "../errors.js";
import type { LLMErrors } from "../errors.js";
import { chatToolsRequireResponsesError, warnChatToolsReasoningDisabledOnce } from "./chat-tools-rules.js";
import { openAIToolChoiceField } from "./tool-choice.js";
import { mapProviderError, resolveProviderApiKey } from "../provider-error.js";
import { runStructuredParseWithRetry } from "../structured-parse-retry.js";
import type {
  CompletionResponse,
  StreamEvent,
  LLMMessage,
  ToolDefinition,
  ToolCall,
  TokenLogprob,
  LLMProvider,
} from "../types.js";
import { estimateTokenCount } from "../token-counter.js";
import { costFields, openAICompatBillableUsage } from "../price-book/price-usage.js";
import type { PricingRegistry } from "../price-book/schema.js";
import { retryStreamBeforeFirstEmission, withRetryAndTimeout } from "../retry.js";
import { createStreamToolCallAccumulator } from "../stream-tool-call-accumulator.js";
import { abortableStreamAsync } from "../streaming-helpers.js";
import { selectAdapter } from "../adapter.js";
import {
  deepClone,
  isStrictCompatible,
  normalizeToolSchemaFor,
  type ToolJSONSchema,
} from "../schema-utils.js";
import { resolveThinkingEnabled, reserveThinkingBudget } from "../thinking/index.js";
import { resolveCapability } from "../capability-resolver.js";
import { clampOutputBudget } from "../params/output-budget.js";
import { resolveCloudTimeoutMs } from "../params/cloud-timeout.js";
import { markCutOffToolCalls, reportedStopReason, resolveStopReason } from "../params/stop-reason.js";
import { emitContentDegradations, resolveContentPolicy } from "../content-parts.js";
import { mapOpenAIMessages, OPENAI_INPUT_MODALITIES } from "./openai-messages.js";
import { resolveOpenAIPromptCacheKeyField } from "./openai-prompt-cache-key.js";
import { proxyFetch } from "./proxy-fetch.js";
import { importProviderSdk, isTaggedLLMError } from "./load-sdk.js";

// ─── Token-limit field selection ───
// gpt-5.x / o-series reject `max_tokens` (400) and require `max_completion_tokens`
// on every call — thinking merely adds the reserve + reasoning_effort on top.
// Driven by the capability flag `requiresMaxCompletionTokens`; legacy models
// (gpt-4o family) keep plain `max_tokens`.
//
// F1: the final wire value (budget + thinking reserve) is clamped against the
// capability's authoritative output ceiling here — this is the single
// wire-assembly point for all three methods × all openai-compat providers
// (openai/groq/xai), and litellm reuses it for dialect parity (F6).
/** @internal Exported for litellm reuse + unit testing only */
export const buildTokenField = (
  cap: {
    readonly requiresMaxCompletionTokens?: boolean;
    readonly maxOutputTokens?: number;
    readonly source?: string;
    readonly chatToolsRequireNoReasoning?: boolean;
  },
  answerBudget: number,
  reserve: number | undefined,
  effort: string,
  hasTools = false,
): Record<string, unknown> => {
  // GPT-5.6 Sol / GPT-6 Sol / GPT-6 Luna reject function tools on Chat
  // Completions unless `reasoning_effort` is "none", including on the default
  // (no reserve) path. Tools keep working; reasoning is disabled for the call.
  if (hasTools && cap.chatToolsRequireNoReasoning === true) {
    return {
      max_completion_tokens: clampOutputBudget(
        reserve !== undefined ? answerBudget + reserve : answerBudget,
        cap,
      ),
      reasoning_effort: "none",
    };
  }
  return reserve !== undefined
    ? {
        max_completion_tokens: clampOutputBudget(answerBudget + reserve, cap),
        reasoning_effort: effort,
      }
    : cap.requiresMaxCompletionTokens
      ? { max_completion_tokens: clampOutputBudget(answerBudget, cap) }
      : { max_tokens: clampOutputBudget(answerBudget, cap) };
};

/**
 * `temperature` field: omitted on the thinking-reserve path and for the
 * gpt-5 / o-series family (live-confirmed: gpt-5-mini 400s on any value but
 * the default 1). Non-reasoning models keep it.
 * @internal Exported for unit testing only
 */
export const buildTemperatureField = (
  cap: { readonly requiresMaxCompletionTokens?: boolean },
  reserve: number | undefined,
  temperature: number,
): Record<string, unknown> =>
  reserve === undefined && !cap.requiresMaxCompletionTokens ? { temperature } : {};

// ─── OpenAI Message Conversion ─── (./openai-messages.ts)

export { toOpenAIMessages } from "./openai-messages.js";

// ─── OpenAI Tool Conversion ───

/**
 * Identify if a model supports Structured Tool Calling (Strict Mode).
 * Supported by gpt-4o-2024-08-06+, gpt-4o-mini, o1, o3-mini, and later models.
 */
/** @internal Exported for testing only */
export const isStrictToolCallingSupported = (model: string): boolean => {
  const m = model.toLowerCase();
  return (
    (m.includes("gpt-4o") && (m.includes("2024-08-06") || m.includes("2024-11-20") || !m.includes("2024-05-13"))) ||
    m.includes("gpt-4o-mini") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4")
  );
};

/** Recursive JSON-Schema shape for tool schemas; defined in `schema-utils.ts`. */
export type JSONSchema = ToolJSONSchema;

const isJSONSchemaObject = (value: unknown): value is JSONSchema =>
  typeof value === "object" && value !== null;

const STRUCTURAL_KEYS = ["properties", "required", "items", "additionalProperties", "enum"] as const;

/** Apply strict-mode rules to one node and, recursively, every nested object, array `items` and `anyOf` branch. */
const strictify = (node: JSONSchema): void => {
  delete node.default;

  if (Array.isArray(node.anyOf)) {
    for (const branch of node.anyOf) if (isJSONSchemaObject(branch)) strictify(branch);
  }
  if (isJSONSchemaObject(node.items) && !Array.isArray(node.items)) {
    strictify(node.items);
  }

  if (node.type === "object" && node.properties) {
    const originalRequired = new Set<string>(node.required ?? []);
    node.additionalProperties = false;
    // OpenAI Strict Mode requires ALL properties to be listed in 'required'
    node.required = Object.keys(node.properties);

    for (const key of Object.keys(node.properties)) {
      const prop = node.properties[key];
      if (!isJSONSchemaObject(prop)) continue;

      // Properties that were NOT originally required become nullable so the
      // model can pass null instead of omitting them (strict mode forbids omission)
      if (!originalRequired.has(key) && typeof prop.type === "string" && prop.type !== "null" && !prop.anyOf) {
        const branch: JSONSchema = { type: prop.type };
        const moved: Record<string, unknown> = branch;
        const source: Record<string, unknown> = prop;
        for (const k of STRUCTURAL_KEYS) {
          if (k in source) {
            moved[k] = source[k];
            delete source[k];
          }
        }
        prop.anyOf = [branch, { type: "null" }];
        delete prop.type;
      }
      strictify(prop);
    }
  }
};

/**
 * Transform a JSON Schema into an OpenAI-compatible "Strict" schema, applied
 * recursively to nested objects, array `items` and every `anyOf` branch.
 * 1. Sets additionalProperties: false
 * 2. Moves all properties into the required array
 * 3. Removes 'default' values (not supported in strict mode)
 * 4. Makes originally-optional properties nullable
 */
/** @internal Exported for testing only */
export const toStrictToolSchema = (schema: unknown): unknown => {
  if (!isJSONSchemaObject(schema)) return schema;
  const newSchema = deepClone<JSONSchema>(schema);
  strictify(newSchema);
  return newSchema;
};

/**
 * Map a tool to the OpenAI wire shape. The schema is normalized first; `strict`
 * is used only when requested AND the normalized schema can satisfy strict mode,
 * so one malformed MCP tool never fails the run.
 */
/** @internal Exported for testing only */
export const toOpenAITool = (tool: ToolDefinition, strict: boolean) => {
  const normalized = normalizeToolSchemaFor(tool.name, tool.inputSchema);
  const useStrict = strict && isStrictCompatible(normalized);
  return {
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: useStrict ? toStrictToolSchema(normalized) : normalized,
      strict: useStrict || undefined,
    },
  };
};

// ─── OpenAI-Compatible Provider Factory ───

/**
 * Options for {@link makeOpenAICompatProvider}. OpenAI, Groq, and xAI all speak
 * the OpenAI Chat Completions wire format; they differ only in base URL, API
 * key, capability rows, embedding support, and the fallback model used when the
 * configured `defaultModel` belongs to another provider.
 */
export interface OpenAICompatOptions {
  /** Canonical provider identity (drives capability lookup + error tagging). */
  readonly providerName: LLMProvider;
  /** Extract this provider's API key from the resolved LLMConfig. */
  readonly resolveApiKey: (config: typeof LLMConfig.Service) => string | undefined;
  /**
   * Env var name this provider's own key is read from, surfaced in the
   * refusal message when no key is configured (D-2026-09-08-O).
   */
  readonly apiKeyEnvVar: string;
  /** Resolve the base URL override; `undefined` uses the SDK default (OpenAI). */
  readonly resolveBaseUrl?: (config: typeof LLMConfig.Service) => string | undefined;
  /** Model used when `config.defaultModel` targets another provider (e.g. claude). */
  readonly fallbackModel: string;
  /** Whether this provider exposes an embeddings endpoint. Groq/xAI do not. */
  readonly supportsEmbeddings: boolean;
  /**
   * Whether this provider supports `logprobs`/`top_logprobs`. OpenAI does;
   * Groq explicitly lists them as unsupported and xAI/Grok rejects them, so a
   * forwarded `logprobs` would 400. Defaults to `true` when omitted.
   */
  readonly supportsLogprobs?: boolean;
}

export const makeOpenAICompatProvider = (opts: OpenAICompatOptions) =>
  Layer.effect(
  LLMService,
  Effect.gen(function* () {
    const config = yield* LLMConfig;
    const { providerName, resolveApiKey, resolveBaseUrl, fallbackModel, supportsEmbeddings, apiKeyEnvVar } = opts;
    const supportsLogprobs = opts.supportsLogprobs ?? true;
    const promptCacheKeyFor = (model: string, systemPrompt?: string, tools?: readonly ToolDefinition[]) =>
      resolveOpenAIPromptCacheKeyField({ providerName, explicitKey: config.openaiPromptCacheKey, model, systemPrompt, tools });
    // `.withProvider(p, { apiKey })` wins over the provider's env-derived key.
    const key = resolveProviderApiKey(config.providerConfig, resolveApiKey(config));
    const toEffectError = (error: unknown, provider: LLMProvider, model?: string): LLMErrors =>
      mapProviderError(error, provider, model, key.source);

    // Lazy-load the SDK via dynamic import so Bun `mock.module(...)` can
    // intercept it during tests (CJS `require()` is not reliably interceptable
    // across module boundaries in Bun). Mirrors the Gemini/Local provider
    // loading pattern.
    type OpenAIClient = {
      chat: {
        completions: {
          // Second arg: SDK request options. `signal` cancels the HTTP request.
          create: (opts: unknown, reqOpts?: { signal?: AbortSignal }) => Promise<unknown>;
        };
      };
      embeddings: {
        create: (opts: unknown) => Promise<{ data: Array<{ embedding: number[] }> }>;
      };
    };
    type OpenAIModule = {
      default: new (opts: { apiKey?: string; baseURL?: string; defaultHeaders?: Record<string, string>; fetch?: typeof fetch }) => OpenAIClient;
    };

    let _clientPromise: Promise<OpenAIClient> | null = null;
    const getClient = (): Promise<OpenAIClient> => {
      if (!_clientPromise) {
        // `config.providerConfig` is the runtime override set via
        // `.withProvider(provider, { baseUrl, apiKey, headers })` — it wins
        // over each provider's own named field/env-var resolution
        // (`resolveApiKey`/`resolveBaseUrl`), same precedence as litellm.ts.
        const baseURL = config.providerConfig?.baseUrl ?? resolveBaseUrl?.(config);
        const apiKey = key.apiKey;
        const headers = config.providerConfig?.headers;
        // D-2026-09-08-O: the `openai` SDK falls back to OPENAI_API_KEY when
        // apiKey is undefined. For any provider other than openai itself that
        // would send an OpenAI key to a third-party host — refuse instead.
        if (apiKey === undefined && providerName !== "openai") {
          return Promise.reject(
            new Error(
              `${providerName}: no API key. Set ${apiKeyEnvVar} (loaded before build()) ` +
                `or pass .withProvider("${providerName}", { apiKey }).`,
            ),
          );
        }
        _clientPromise = importProviderSdk(
          "openai",
          providerName,
          () => import("openai") as unknown as Promise<OpenAIModule>,
        )
          .then(({ default: OpenAI }) => {
            // HTTPS_PROXY/HTTP_PROXY: the SDK ignores them, so hand it a proxy fetch.
            const sdkFetch = proxyFetch();
            return new OpenAI({
              apiKey,
              ...(baseURL ? { baseURL } : {}),
              ...(headers ? { defaultHeaders: headers } : {}),
              ...(sdkFetch ? { fetch: sdkFetch } : {}),
            });
          })
          .catch((error) => {
            _clientPromise = null;
            throw error;
          });
      }
      return _clientPromise;
    };

    // When the configured default model belongs to another provider (the global
    // default is a claude model), fall back to this provider's own default.
    const defaultModel = config.defaultModel.startsWith("claude")
      ? fallbackModel
      : config.defaultModel;

    return LLMService.of({
      complete: (request) => {
        // F4: one resolved binding drives BOTH Effect.timeout and the
        // timeoutMs restated in the error — the two can never drift.
        const timeoutMs = resolveCloudTimeoutMs(request, config);
        return Effect.gen(function* () {
          const client = yield* Effect.tryPromise({
            try: () => getClient(),
            catch: (error) => toEffectError(error, providerName),
          });
          const model = typeof request.model === 'string'
            ? request.model
            : request.model?.model ?? defaultModel;

          const cap = resolveCapability(providerName, model);
          const { messages, degraded } = mapOpenAIMessages(
            request.messages,
            resolveContentPolicy(OPENAI_INPUT_MODALITIES, cap),
          );
          yield* emitContentDegradations(providerName, model, degraded);
          if (request.systemPrompt) {
            messages.unshift({ role: "system", content: request.systemPrompt });
          }

          const answerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const thinkEnabled = resolveThinkingEnabled(providerName, model, config.thinking, cap.supportsThinkingMode, request.thinking);
          const reserve = reserveThinkingBudget(answerBudget, cap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: thinkEnabled,
          });
          const hasTools = request.tools !== undefined && request.tools.length > 0;
          // Responses-only models: fail before the network call with an
          // actionable error instead of forwarding the provider's raw 400.
          if (hasTools && cap.chatToolsRequireResponses === true) {
            return yield* Effect.fail(chatToolsRequireResponsesError(providerName, model));
          }
          if (hasTools && cap.chatToolsRequireNoReasoning === true && reserve !== undefined) {
            warnChatToolsReasoningDisabledOnce(providerName, model);
          }
          const tokenField = buildTokenField(cap, answerBudget, reserve, config.thinkingOptions?.effort ?? "medium", hasTools);

          const requestBody: Record<string, unknown> = {
                model,
                ...tokenField,
                // I1: reasoning models (reserve !== undefined) reject
                // `temperature` → omit it; keep it on the non-reasoning path.
                ...buildTemperatureField(cap, reserve, request.temperature ?? config.defaultTemperature),
                messages,
                stop: request.stopSequences
                  ? [...request.stopSequences]
                  : undefined,
                // Best-effort reproducible decoding (request-seed.ts); request seed, else LLMConfig.defaultSeed; neither = no key.
                ...((request.seed ?? config.defaultSeed) !== undefined ? { seed: request.seed ?? config.defaultSeed } : {}),
                ...promptCacheKeyFor(model, request.systemPrompt, request.tools),
          };

          // Groq/xAI reject logprobs (unsupported) → only forward when the
          // provider actually supports them, else the request 400s.
          if (request.logprobs && supportsLogprobs) {
            requestBody.logprobs = true;
            if (request.topLogprobs != null) {
              requestBody.top_logprobs = request.topLogprobs;
            }
          }

          if (request.tools && request.tools.length > 0) {
            const strict = isStrictToolCallingSupported(model);
            requestBody.tools = request.tools.map((t) => toOpenAITool(t, strict));
            Object.assign(requestBody, openAIToolChoiceField(request));
          }

          const response = yield* Effect.tryPromise({
            // `signal` fires when the fiber is interrupted, so the HTTP
            // request is cancelled instead of running on (and billing).
            try: (signal) => client.chat.completions.create(requestBody, { signal }),
            catch: (error) => toEffectError(error, providerName),
          });

          const mapped = mapOpenAIResponse(
            response as OpenAIRawResponse,
            model,
            config.pricingRegistry,
            providerName,
          );
          // Cluster B parity (mirrors gemini.ts): surface a non-OK finish with
          // empty content as an error rather than a silent empty-success the
          // agent can't tell apart from a clean finish.
          const rawFinish = (response as OpenAIRawResponse).choices[0]?.finish_reason;
          const hasContent =
            (mapped.content?.length ?? 0) > 0 || (mapped.toolCalls?.length ?? 0) > 0;
          if ((rawFinish === "length" || rawFinish === "content_filter") && !hasContent) {
            return yield* Effect.fail(
              new LLMError({
                provider: providerName,
                ...(rawFinish === "content_filter"
                  ? { errorClass: "content_filter" as const, retryable: false }
                  : {}),
                message:
                  rawFinish === "length"
                    ? `${providerName} response ended with finish_reason=length and no content. The output token budget was exhausted before any visible text was emitted — raise maxTokens.`
                    : `${providerName} response ended with finish_reason=content_filter and no content. The response was blocked by the content filter.`,
              }),
            );
          }
          return mapped;
        }).pipe((effect) =>
          // G2 default is 120s (30s was too tight for thinking/reasoning
          // models); F4 makes it request/config-resolvable — see
          // resolveCloudTimeoutMs.
          withRetryAndTimeout(effect, {
            timeoutMs,
            onTimeout: () =>
              new LLMTimeoutError({
                message: "LLM request timed out",
                provider: providerName,
                timeoutMs,
              }),
          }),
        );
      },

      stream: (request) =>
        Effect.gen(function* () {
          const client = yield* Effect.tryPromise({
            try: () => getClient(),
            catch: (error) => toEffectError(error, providerName),
          });
          const model = typeof request.model === 'string'
            ? request.model
            : request.model?.model ?? defaultModel;

          // M12 Hook 1/7 — adapter selection decided up-front. When the
          // adapter supplies parseToolCalls we SUPPRESS per-chunk tool_use_*
          // emissions and synthesize them at finish_reason from the
          // accumulated tool-call map. See anthropic.ts stream() for the
          // canonical comment.
          const { adapter: streamAdapter } = selectAdapter(
            { supportsToolCalling: true },
            "frontier",
            model,
          );
          const useAdapterNormalization =
            typeof streamAdapter.parseToolCalls === "function";

          const streamCap = resolveCapability(providerName, model);
          const streamAnswerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const streamThinkEnabled = resolveThinkingEnabled(providerName, model, config.thinking, streamCap.supportsThinkingMode, request.thinking);
          const streamReserve = reserveThinkingBudget(streamAnswerBudget, streamCap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: streamThinkEnabled,
          });
          const streamHasTools = request.tools !== undefined && request.tools.length > 0;
          // Fail before returning the stream so callers see the actionable
          // error rather than a raw provider 400 mid-stream.
          if (streamHasTools && streamCap.chatToolsRequireResponses === true) {
            return yield* Effect.fail(chatToolsRequireResponsesError(providerName, model));
          }
          if (streamHasTools && streamCap.chatToolsRequireNoReasoning === true && streamReserve !== undefined) {
            warnChatToolsReasoningDisabledOnce(providerName, model);
          }
          const streamTokenField = buildTokenField(streamCap, streamAnswerBudget, streamReserve, config.thinkingOptions?.effort ?? "medium", streamHasTools);
          const streamMapped = mapOpenAIMessages(
            request.messages,
            resolveContentPolicy(OPENAI_INPUT_MODALITIES, streamCap),
          );
          yield* emitContentDegradations(providerName, model, streamMapped.degraded);

          return retryStreamBeforeFirstEmission(abortableStreamAsync<StreamEvent, LLMErrors>((emit, signal) => {
            const doStream = async () => {
              try {
                const stream = (await client.chat.completions.create({
                  model,
                  ...streamTokenField,
                  // I1: omit temperature on the reasoning path (reserve set).
                  ...buildTemperatureField(streamCap, streamReserve, request.temperature ?? config.defaultTemperature),
                  messages: (() => {
                    const msgs = [...streamMapped.messages];
                    if (request.systemPrompt) {
                      msgs.unshift({ role: "system", content: request.systemPrompt });
                    }
                    return msgs;
                  })(),
                  tools: request.tools && request.tools.length > 0
                    ? request.tools.map((t) => toOpenAITool(t, isStrictToolCallingSupported(model)))
                    : undefined,
                  ...openAIToolChoiceField(request),
                  ...((request.seed ?? config.defaultSeed) !== undefined ? { seed: request.seed ?? config.defaultSeed } : {}),
                  ...promptCacheKeyFor(model, request.systemPrompt, request.tools),
                  stream: true,
                  stream_options: { include_usage: true },
                }, { signal })) as AsyncIterable<unknown>;

                let fullContent = "";
                // Shared streamed tool-call accumulator (per-index map +
                // adapter-normalized finish synthesis). See
                // stream-tool-call-accumulator.ts.
                const streamToolCalls = createStreamToolCallAccumulator({
                  emit,
                  useAdapterNormalization,
                  parseToolCalls: streamAdapter.parseToolCalls,
                  model,
                  providerShortId: "openai",
                  getTextContent: () => fullContent,
                });
                let finalUsage: {
                  prompt_tokens: number;
                  completion_tokens: number;
                  prompt_tokens_details?: { cached_tokens?: number };
                  completion_tokens_details?: { reasoning_tokens?: number };
                } | undefined;

                for await (const chunk of stream as AsyncIterable<{
                  choices: Array<{
                    delta: {
                      content?: string;
                      tool_calls?: Array<{
                        index: number;
                        id?: string;
                        function?: { name?: string; arguments?: string };
                      }>;
                    };
                    finish_reason?: string;
                  }>;
                  usage?: {
                    prompt_tokens: number;
                    completion_tokens: number;
                    prompt_tokens_details?: { cached_tokens?: number };
                    completion_tokens_details?: { reasoning_tokens?: number };
                  };
                }>) {
                  const delta = chunk.choices[0]?.delta?.content;
                  if (delta) {
                    fullContent += delta;
                    emit.single({ type: "text_delta", text: delta });
                  }

                  // Accumulate tool-call deltas. When adapter normalization
                  // is active we still accumulate (so we can synthesize at
                  // finish_reason) but the accumulator suppresses per-chunk
                  // emissions.
                  streamToolCalls.accumulate(chunk.choices[0]?.delta?.tool_calls);

                  // Capture final usage (reported after all content chunks when stream_options.include_usage is true)
                  if (chunk.usage) {
                    finalUsage = chunk.usage;
                  }

                  if (chunk.choices[0]?.finish_reason) {
                    // Adapter-normalized end-of-stream tool-call synthesis
                    // (shared helper: builds the OpenAI-shaped response and
                    // emits start+delta per normalized call).
                    streamToolCalls.synthesize(chunk.choices[0].finish_reason);
                    // Cluster B parity (mirrors gemini.ts stream guard): a
                    // non-OK finish with no content must fail, not emit an
                    // empty content_complete the kernel reads as a clean finish.
                    const fr = chunk.choices[0].finish_reason;
                    if (
                      (fr === "length" || fr === "content_filter") &&
                      fullContent.length === 0 &&
                      streamToolCalls.size === 0
                    ) {
                      emit.fail(
                        new LLMError({
                          provider: providerName,
                          message:
                            fr === "length"
                              ? `${providerName} stream ended with finish_reason=length and no content. The output token budget was exhausted before any visible text was emitted — raise maxTokens.`
                              : `${providerName} stream ended with finish_reason=content_filter and no content. The response was blocked by the content filter.`,
                        }),
                      );
                      return;
                    }
                    emit.single({
                      type: "content_complete",
                      content: fullContent,
                      // Same rule as complete(): a cut-off wins over tool calls.
                      stopReason: resolveStopReason(fr, "openai", streamToolCalls.size > 0),
                    });
                  }
                }

                // Emit usage only when the final usage chunk arrived
                // (stream_options.include_usage). No chunk = not reported:
                // emitting 0/0 would present an unmeasured split as measured.
                if (finalUsage) {
                  // Absent half = unknown (undefined), never a measured 0. Cost
                  // is priced on the reported halves only.
                  const inputTokens = finalUsage.prompt_tokens;
                  const outputTokens = finalUsage.completion_tokens;
                  const cachedTokens = finalUsage.prompt_tokens_details?.cached_tokens;
                  emit.single({
                    type: "usage",
                    usage: {
                      inputTokens,
                      outputTokens,
                      totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
                      ...costFields(providerName, model, openAICompatBillableUsage(finalUsage), config.pricingRegistry),
                      ...(typeof cachedTokens === "number"
                        ? { cacheReadInputTokens: cachedTokens }
                        : {}),
                      ...(typeof finalUsage.completion_tokens_details?.reasoning_tokens === "number"
                        ? { reasoningTokens: finalUsage.completion_tokens_details.reasoning_tokens }
                        : {}),
                    },
                  });
                }
                emit.end();
              } catch (error) {
                // Our own cancellation, not a provider fault.
                if (signal.aborted) return;
                // Hotfix 0.5-5: normalize stream errors (parity with complete()).
                emit.fail(toEffectError(error, providerName, model));
              }
            };
            void doStream();
          }));
        }),

      completeStructured: (request) =>
        Effect.gen(function* () {
          const jsonSchema = JSONSchema.make(request.outputSchema);
          const schemaObj = deepClone<Record<string, unknown>>(jsonSchema);
          const schemaStr = JSON.stringify(schemaObj, null, 2);
          const model = typeof request.model === 'string'
            ? request.model
            : request.model?.model ?? defaultModel;
          const client = yield* Effect.tryPromise({
            try: () => getClient(),
            catch: (error) => toEffectError(error, providerName),
          });
          const maxRetries = request.maxParseRetries ?? 2;

          // ── Native JSON Schema mode (gpt-4o-2024-08-06+, o-series, gpt-4.1) ──
          // Use response_format with json_schema for strict enforcement.
          const structuredCap = resolveCapability(providerName, model);
          const structuredAnswerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const structuredThinkEnabled = resolveThinkingEnabled(providerName, model, config.thinking, structuredCap.supportsThinkingMode, request.thinking);
          const structuredReserve = reserveThinkingBudget(structuredAnswerBudget, structuredCap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: structuredThinkEnabled,
          });
          const structuredTokenField = buildTokenField(structuredCap, structuredAnswerBudget, structuredReserve, config.thinkingOptions?.effort ?? "medium");

          const requestBody: Record<string, unknown> = {
            model,
            ...structuredTokenField,
            // I1: omit temperature on the reasoning path (reserve set).
            ...buildTemperatureField(structuredCap, structuredReserve, request.temperature ?? config.defaultTemperature),
            ...((request.seed ?? config.defaultSeed) !== undefined ? { seed: request.seed ?? config.defaultSeed } : {}),
            ...promptCacheKeyFor(model, request.systemPrompt),
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "structured_output",
                strict: true,
                schema: schemaObj,
              },
            },
          };

          const messages: LLMMessage[] = [
            ...request.messages,
            {
              role: "user" as const,
              content: `Respond with JSON matching this schema:\n${schemaStr}`,
            },
          ];

          return yield* runStructuredParseWithRetry({
            outputSchema: request.outputSchema,
            schemaStr,
            maxRetries,
            runAttempt: ({ attempt, lastError }) =>
              Effect.gen(function* () {
                const msgs =
                  attempt === 0
                    ? messages
                    : [
                        ...messages,
                        {
                          role: "assistant" as const,
                          content: String(lastError),
                        },
                        {
                          role: "user" as const,
                          content: `That response did not match the schema. Error: ${String(lastError)}. Please try again.`,
                        },
                      ];

                const wire = mapOpenAIMessages(msgs, resolveContentPolicy(OPENAI_INPUT_MODALITIES, structuredCap));
                yield* emitContentDegradations(providerName, model, wire.degraded);
                const completeResult = yield* Effect.tryPromise({
                  try: (signal) =>
                    client.chat.completions.create({
                      ...requestBody,
                      messages: wire.messages,
                    }, { signal }),
                  catch: (error) => toEffectError(error, providerName),
                });

                const raw = completeResult as OpenAIRawResponse;
                const mapped = mapOpenAIResponse(raw, model, config.pricingRegistry, providerName);
                const stopReason = reportedStopReason(raw.choices[0]?.finish_reason, "openai");
                // No thinkingChars: Chat Completions returns no reasoning text
                // (only a reasoning token count in usage details).
                return { content: mapped.content, usage: mapped.usage, ...(stopReason !== undefined ? { stopReason } : {}) };
              }),
          });
        }),

      embed: (texts, model) =>
        supportsEmbeddings
          ? Effect.tryPromise({
              try: async () => {
                const client = await getClient();
                const embeddingModel =
                  model ?? config.embeddingConfig.model;
                const batchSize = config.embeddingConfig.batchSize ?? 100;
                const results: number[][] = [];

                for (let i = 0; i < texts.length; i += batchSize) {
                  const batch = texts.slice(i, i + batchSize);
                  const response = await client.embeddings.create({
                    model: embeddingModel,
                    input: [...batch],
                    dimensions: config.embeddingConfig.dimensions,
                  });
                  results.push(
                    ...response.data.map(
                      (d: { embedding: number[] }) => d.embedding,
                    ),
                  );
                }

                return results;
              },
              catch: (error) =>
                isTaggedLLMError(error)
                  ? error
                  : new LLMError({
                      message: `Embedding failed: ${error}`,
                      provider: providerName,
                      cause: error,
                    }),
            })
          : Effect.fail(
              new LLMError({
                provider: providerName,
                message:
                  `${providerName} does not expose an embeddings endpoint. ` +
                  `Route embeddings to a provider that does by setting ` +
                  `EMBEDDING_PROVIDER=openai (or ollama) — see EmbeddingConfig.provider.`,
              }),
            ),

      countTokens: (messages) =>
        Effect.gen(function* () {
          return yield* estimateTokenCount(messages);
        }),

      getModelConfig: () =>
        Effect.succeed({
          provider: providerName,
          model: defaultModel,
        }),

      getStructuredOutputCapabilities: () =>
        Effect.succeed({
          nativeJsonMode: true,
          jsonSchemaEnforcement: true,
          prefillSupport: false,
          grammarConstraints: false,
        }),

      capabilities: () =>
        Effect.succeed({
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsStructuredOutput: true,
          supportsLogprobs,
          inputModalities: OPENAI_INPUT_MODALITIES,
        } satisfies ProviderCapabilities),
    });
  }),
);

// ─── Concrete OpenAI-Compatible Provider Layers ───

/** OpenAI (GPT / o-series). Native embeddings. */
export const OpenAIProviderLive = makeOpenAICompatProvider({
  providerName: "openai",
  resolveApiKey: (c) => c.openaiApiKey,
  apiKeyEnvVar: "OPENAI_API_KEY",
  fallbackModel: "gpt-4o",
  supportsEmbeddings: true,
});

/** Groq LPU inference — OpenAI-compatible; no embeddings, no logprobs. */
export const GroqProviderLive = makeOpenAICompatProvider({
  providerName: "groq",
  resolveApiKey: (c) => c.groqApiKey,
  apiKeyEnvVar: "GROQ_API_KEY",
  resolveBaseUrl: (c) => c.groqBaseUrl ?? "https://api.groq.com/openai/v1",
  fallbackModel: "openai/gpt-oss-120b",
  supportsEmbeddings: false,
  supportsLogprobs: false,
});

/** xAI Grok — OpenAI-compatible; no embeddings, no logprobs. */
export const XAIProviderLive = makeOpenAICompatProvider({
  providerName: "xai",
  resolveApiKey: (c) => c.xaiApiKey,
  apiKeyEnvVar: "XAI_API_KEY",
  resolveBaseUrl: (c) => c.xaiBaseUrl ?? "https://api.x.ai/v1",
  fallbackModel: "grok-4.7",
  supportsEmbeddings: false,
  supportsLogprobs: false,
});

// ─── OpenAI Response Mapping ───

type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type OpenAILogprobContent = {
  token: string;
  logprob: number;
  top_logprobs?: Array<{ token: string; logprob: number }>;
};

type OpenAIRawResponse = {
  choices: Array<{
    message: {
      content: string | null;
      role: string;
      tool_calls?: OpenAIToolCall[];
    };
    finish_reason: string;
    logprobs?: {
      content?: OpenAILogprobContent[];
    } | null;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
  model: string;
};

const mapOpenAIResponse = (
  response: OpenAIRawResponse,
  model: string,
  registry: PricingRegistry | undefined,
  /** Price-book provider: openai, groq or xai (they share this mapper). */
  provider: string,
): CompletionResponse => {
  const message = response.choices[0]?.message;
  const content = message?.content ?? "";
  const rawToolCalls = message?.tool_calls;

  const hasToolCalls = rawToolCalls && rawToolCalls.length > 0;

  // Shared rule: a cut-off ("length") wins over tool calls, then tool calls
  // mean tool_use, then the table mapping.
  const stopReason = resolveStopReason(response.choices[0]?.finish_reason, "openai", hasToolCalls === true);

  // M12 Hook 1/7 — give the calibrated/tier ProviderAdapter first crack at
  // normalizing tool calls (e.g., OpenAI nullable inputs, alternate field
  // names). When the adapter returns undefined or no calibration is
  // registered for `model`, fall through to the default OpenAI-shaped
  // extraction (with the existing JSON.parse + {raw} repair). Pattern
  // mirrors local.ts:440-465.
  const { adapter: providerAdapter } = selectAdapter(
    { supportsToolCalling: true },
    "frontier",
    model,
  );
  const adapterParsed = hasToolCalls
    ? providerAdapter.parseToolCalls?.(response, model)
    : undefined;
  const toolCalls: ToolCall[] | undefined = adapterParsed
    ? adapterParsed.map((tc, i) => ({
        // Preserve the original OpenAI tool_call_id when present (the kernel
        // uses it for tool_result correlation). Synthesize only when the
        // adapter introduced a tool call the raw response lacks at this index.
        id: rawToolCalls?.[i]?.id ?? `openai-tc-${i}`,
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
        return {
          id: tc.id,
          name: tc.function.name,
          input,
        };
      })
    : undefined;

  // Extract logprobs from OpenAI response if present
  const rawLogprobs = response.choices[0]?.logprobs?.content;
  const logprobs: TokenLogprob[] | undefined = rawLogprobs
    ? rawLogprobs.map((lp) => ({
        token: lp.token,
        logprob: lp.logprob,
        ...(lp.top_logprobs
          ? {
              topLogprobs: lp.top_logprobs.map((tlp) => ({
                token: tlp.token,
                logprob: tlp.logprob,
              })),
            }
          : {}),
      }))
    : undefined;

  // The installed SDK's usage type predates `completion_tokens_details`, but the
  // wire payload carries it for reasoning models. Narrow locally rather than
  // casting the whole usage object.
  const completionDetails = (
    response.usage as
      | { completion_tokens_details?: { reasoning_tokens?: number } }
      | undefined
  )?.completion_tokens_details;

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
      // Unreported usage = unknown cost, never a measured $0.
      ...(response.usage
        ? costFields(provider, model, openAICompatBillableUsage(response.usage), registry)
        : { priceSource: "unknown" as const }),
      ...(typeof response.usage?.prompt_tokens_details?.cached_tokens === "number"
        ? { cacheReadInputTokens: response.usage.prompt_tokens_details.cached_tokens }
        : {}),
      // Hidden reasoning is a SUBSET of completion_tokens (OpenAI counts it
      // inside), so this is a breakdown, never an addition to the total.
      ...(typeof completionDetails?.reasoning_tokens === "number"
        ? { reasoningTokens: completionDetails.reasoning_tokens }
        : {}),
    },
    model: response.model ?? model,
    toolCalls: markCutOffToolCalls(toolCalls, stopReason, rawToolCalls?.at(-1)?.function.arguments),
    ...(logprobs ? { logprobs } : {}),
  };
};
