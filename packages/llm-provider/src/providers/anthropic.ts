import { Effect, Layer, Stream, Schema, JSONSchema } from "effect";
import { normalizeToolSchemaFor } from "../schema-utils.js";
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
  TokenUsage,
} from "../types.js";
import { estimateTokenCount } from "../token-counter.js";
import { anthropicBillableUsage, costFields, type AnthropicWireUsage } from "../price-book/price-usage.js";
import type { PricingRegistry } from "../price-book/schema.js";
import { retryStreamBeforeFirstEmission, withRetryAndTimeout } from "../retry.js";
import { abortableStreamAsync, emitToolUseDelta, emitToolUseStart } from "../streaming-helpers.js";
import { selectAdapter } from "../adapter.js";
import { resolveCapability } from "../capability-resolver.js";
import {
  resolveThinkingEnabled,
  reserveThinkingBudget,
  buildAnthropicThinkingBody,
  anthropicRequestTemperature,
} from "../thinking/index.js";
import { clampOutputBudget } from "../params/output-budget.js";
import { resolveCloudTimeoutMs } from "../params/cloud-timeout.js";
import { mapStopReason, markCutOffToolCalls, reportedStopReason } from "../params/stop-reason.js";
import { emitContentDegradations, resolveContentPolicy } from "../content-parts.js";
import { ANTHROPIC_INPUT_MODALITIES, toAnthropicMessages } from "./anthropic-messages.js";
import { anthropicThinkingPreference, anthropicToolChoiceField } from "./tool-choice.js";
import {
  ANTHROPIC_STRUCTURED_INSTRUCTION,
  anthropicStructuredRepair,
  anthropicStructuredToolFields,
  structuredToolInputJson,
  toAnthropicStructuredTool,
} from "./anthropic-structured.js";
import { proxyFetch, providerFetch } from "./proxy-fetch.js";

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


// ─── Anthropic Message Conversion: see ./anthropic-messages.ts ───

/** Per-request content policy for an Anthropic model. */
const anthropicContentPolicy = (model: string) =>
  resolveContentPolicy(ANTHROPIC_INPUT_MODALITIES, resolveCapability("anthropic", model));

/** @internal Exported for testing only */
export const toAnthropicTool = (tool: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}) => ({
  name: tool.name,
  description: tool.description,
  input_schema: {
    type: "object" as const,
    ...normalizeToolSchemaFor(tool.name, tool.inputSchema),
  },
});

/** Resolve effective Anthropic cache TTL (`request.model.cacheTtl` > `config.anthropicCacheTtl`). */
const resolveAnthropicCacheTtl = (
  requestModel: string | { readonly cacheTtl?: "5m" | "1h" } | undefined,
  config: { readonly anthropicCacheTtl?: "5m" | "1h" },
): "5m" | "1h" | undefined =>
  (typeof requestModel === "object" ? requestModel?.cacheTtl : undefined) ??
  config.anthropicCacheTtl;

/**
 * The top-level `cache_control` request field. Default (`anthropicCacheTtl`
 * unset or `"5m"`) is byte-identical to `{ type: "ephemeral" }`; `"1h"` adds
 * the 1-hour TTL.
 */
export const anthropicCacheControl = (config: {
  readonly anthropicCacheTtl?: "5m" | "1h";
}): { type: "ephemeral"; ttl?: "1h" } =>
  config.anthropicCacheTtl === "1h"
    ? { type: "ephemeral", ttl: "1h" }
    : { type: "ephemeral" };

// ── Prompt caching (automatic) ───────────────────────────────────────────────
// Anthropic's automatic caching mode: a single top-level `cache_control: {
// type: "ephemeral" }` field on the request (a sibling of `model`/`system`/
// `messages`/`tools`, not nested inside any of them). The provider applies
// the cache breakpoint to the last cacheable block by itself, and moves it
// forward as the conversation grows — exactly the shape of RA's agentic
// loop, where `messages` grows by one assistant turn + tool results each
// kernel iteration.
//
// This replaces the three hand-placed breakpoints this file used to carry
// (last tool, system text block, last tool_result message). Per Anthropic's
// own docs the cache is hierarchical — tools, then system, then messages —
// and a change at any level invalidates that level and everything after it,
// regardless of which caching mode is used. The manual scheme only ever
// bought fine-grained *placement* control over where within that hierarchy
// the breakpoints sat; it never bought independent invalidation control
// between tools/system/messages, since the hierarchy invalidates downstream
// levels either way. RA never used the placement control for anything — the
// three breakpoints were always "cache as much of the prefix as possible" —
// so automatic caching gets the same effective caching with none of the
// index-tracking.
//
// Per-model minimum cacheable block still applies identically under
// automatic caching: Sonnet 1024 tok, Haiku 4096 tok. A request whose
// cacheable prefix is below the threshold simply doesn't cache — no error,
// no marker to condition on.

// ─── Anthropic Provider Layer ───

export const AnthropicProviderLive = Layer.effect(
  LLMService,
  Effect.gen(function* () {
    const config = yield* LLMConfig;
    // `.withProvider("anthropic", { apiKey })` wins over ANTHROPIC_API_KEY.
    const key = resolveProviderApiKey(config.providerConfig, config.anthropicApiKey);
    const toEffectError = (error: unknown, provider: "anthropic", model?: string): LLMErrors =>
      mapProviderError(error, provider, model, key.source);

    // Lazy-load the SDK via dynamic import so Bun `mock.module(...)` can
    // intercept it during tests (CJS `require()` is not reliably interceptable
    // across module boundaries in Bun). Mirrors the Gemini/Local provider
    // loading pattern; functionally equivalent to the prior eager require()
    // for the production code path (the SDK module is cached after first
    // resolution).
    type AnthropicClient = {
      messages: {
        // Second arg: SDK request options. `signal` cancels the HTTP request.
        create: (opts: unknown, reqOpts?: { signal?: AbortSignal }) => Promise<unknown>;
        stream: (opts: unknown, reqOpts?: { signal?: AbortSignal }) => {
          on: (event: string, cb: (...args: unknown[]) => void) => void;
        };
      };
    };
    type AnthropicModule = {
      default: new (opts: { apiKey?: string; fetch?: typeof fetch }) => AnthropicClient;
    };

    let _clientPromise: Promise<AnthropicClient> | null = null;
    const getClient = (): Promise<AnthropicClient> => {
      if (!_clientPromise) {
        _clientPromise = (
          import("@anthropic-ai/sdk") as unknown as Promise<AnthropicModule>
        ).then(({ default: Anthropic }) => {
          // HTTPS_PROXY/HTTP_PROXY: the SDK ignores them, so hand it a proxy fetch.
          const sdkFetch = proxyFetch();
          return new Anthropic({ apiKey: key.apiKey, ...(sdkFetch ? { fetch: sdkFetch } : {}) });
        });
      }
      return _clientPromise;
    };

    return LLMService.of({
      complete: (request) => {
        // F4: one resolved binding drives BOTH Effect.timeout and the
        // timeoutMs restated in the error — the two can never drift.
        const timeoutMs = resolveCloudTimeoutMs(request, config);
        return Effect.gen(function* () {
          const client = yield* Effect.promise(() => getClient());
          const model = typeof request.model === 'string'
            ? request.model
            : request.model?.model ?? config.defaultModel;

          const answerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const cap = resolveCapability("anthropic", model);
          const thinkEnabled = resolveThinkingEnabled(
            "anthropic",
            model,
            config.thinking,
            cap.supportsThinkingMode,
            // A forced tool call turns thinking off (Anthropic rejects both).
            anthropicThinkingPreference(request),
          );
          const reserve = reserveThinkingBudget(answerBudget, cap.supportsThinkingMode, {
            ...(config.thinkingOptions ?? {}),
            enabled: thinkEnabled,
          });
          const wire = toAnthropicMessages(request.messages, anthropicContentPolicy(model));
          yield* emitContentDegradations("anthropic", model, wire.degraded);

          const response = yield* Effect.tryPromise({
            // `signal` fires when the fiber is interrupted, so the HTTP
            // request is cancelled instead of running on (and billing).
            try: (signal) =>
              client.messages.create({
                model,
                // F1: clamp the final wire value (answer + thinking reserve)
                // against the model's authoritative output ceiling.
                max_tokens: clampOutputBudget(
                  reserve !== undefined ? answerBudget + reserve : answerBudget,
                  cap,
                ),
                // Automatic prompt caching — see the "Prompt caching
                // (automatic)" note above `toAnthropicMessages`.
                cache_control: anthropicCacheControl({
                  anthropicCacheTtl: resolveAnthropicCacheTtl(request.model, config),
                }),
                system: request.systemPrompt,
                messages: wire.messages,
                stop_sequences: request.stopSequences
                  ? [...request.stopSequences]
                  : undefined,
                tools: request.tools?.map((t) => toAnthropicTool(t)),
                ...anthropicToolChoiceField(request),
                // Thinking-form + temperature: adaptive/enabled shape when
                // thinking is on (temperature omitted — API rejects ≠1);
                // plain temperature when off. See buildAnthropicThinkingBody.
                // Omitted for models whose row sets rejectsTemperature.
                ...buildAnthropicThinkingBody(
                  model,
                  reserve,
                  config.thinkingOptions?.effort,
                  anthropicRequestTemperature(
                    cap,
                    request.temperature ?? config.defaultTemperature,
                  ),
                ),
              }, { signal }),
            catch: (error) => toEffectError(error, "anthropic", model),
          });

          const mapped = mapAnthropicResponse(
            response as AnthropicRawResponse,
            model,
            config.pricingRegistry,
            resolveAnthropicCacheTtl(request.model, config),
          );
          // Cluster B parity (mirrors gemini.ts): don't paper over a non-OK
          // stop with empty content. Anthropic otherwise returns success+empty
          // when the output budget is exhausted (max_tokens) or the model
          // refuses — indistinguishable to the agent from a clean finish.
          const rawStop = (response as AnthropicRawResponse).stop_reason;
          const hasContent =
            (mapped.content?.length ?? 0) > 0 || (mapped.toolCalls?.length ?? 0) > 0;
          if ((rawStop === "max_tokens" || rawStop === "refusal") && !hasContent) {
            return yield* Effect.fail(
              new LLMError({
                provider: "anthropic",
                message:
                  rawStop === "max_tokens"
                    ? "Anthropic response ended with stop_reason=max_tokens and no content. The output token budget was exhausted before any visible text was emitted — raise maxTokens."
                    : "Anthropic response ended with stop_reason=refusal and no content. The model declined to respond.",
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
                provider: "anthropic",
                timeoutMs,
              }),
          }),
        );
      },

      stream: (request) =>
        Effect.gen(function* () {
          const client = yield* Effect.promise(() => getClient());
          const model = typeof request.model === 'string'
            ? request.model
            : request.model?.model ?? config.defaultModel;

          // M12 Hook 1/7 — adapter selection for the streaming tool-call
          // normalization site. Decided UP-FRONT so we choose between
          // per-chunk emission (default) vs. buffered end-of-stream synthesis
          // (adapter-normalized) without ever retracting an already-emitted
          // event. Stream contract: emit.single is one-way.
          const { adapter: streamAdapter } = selectAdapter(
            { supportsToolCalling: true },
            "frontier",
            model,
          );
          const useAdapterNormalization =
            typeof streamAdapter.parseToolCalls === "function";

          const streamAnswerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const streamCap = resolveCapability("anthropic", model);
          const streamThinkEnabled = resolveThinkingEnabled(
            "anthropic",
            model,
            config.thinking,
            streamCap.supportsThinkingMode,
            anthropicThinkingPreference(request),
          );
          const streamReserve = reserveThinkingBudget(
            streamAnswerBudget,
            streamCap.supportsThinkingMode,
            {
              ...(config.thinkingOptions ?? {}),
              enabled: streamThinkEnabled,
            },
          );
          const streamWire = toAnthropicMessages(request.messages, anthropicContentPolicy(model));
          yield* emitContentDegradations("anthropic", model, streamWire.degraded);

          return retryStreamBeforeFirstEmission(abortableStreamAsync<StreamEvent, LLMErrors>((emit, signal) => {
            const stream = client.messages.stream({
              model,
              // F1: clamp the final wire value — mirrors complete().
              max_tokens: clampOutputBudget(
                streamReserve !== undefined
                  ? streamAnswerBudget + streamReserve
                  : streamAnswerBudget,
                streamCap,
              ),
              // Automatic prompt caching — see the "Prompt caching
              // (automatic)" note above `toAnthropicMessages`.
              cache_control: anthropicCacheControl({
                anthropicCacheTtl: resolveAnthropicCacheTtl(request.model, config),
              }),
              system: request.systemPrompt,
              messages: streamWire.messages,
              tools: request.tools?.map((t) => toAnthropicTool(t)),
              ...anthropicToolChoiceField(request),
              ...buildAnthropicThinkingBody(
                model,
                streamReserve,
                config.thinkingOptions?.effort,
                anthropicRequestTemperature(
                  streamCap,
                  request.temperature ?? config.defaultTemperature,
                ),
              ),
            }, { signal });

            // Use raw streamEvent for correct ordering of tool_use events.
            // The helper events (contentBlock, inputJson) fire out of order —
            // inputJson (delta) can arrive before contentBlock (start), causing
            // the kernel to miss accumulating tool call arguments.
            //
            // When `useAdapterNormalization` is true we SUPPRESS per-chunk
            // tool_use_* emissions and synthesize them in `finalMessage` once
            // the adapter has normalized the complete response.
            //
            // Wave 1.2 — extended-thinking deltas route through the SAME
            // `thinking_delta` StreamEvent the local (Ollama) provider emits,
            // gated by the existing `streamThinkEnabled` capability seam
            // (resolveThinkingEnabled — opt-in, never auto-enables). Prior to
            // this they were silently dropped here.
            let accumulatedThinking = "";
            stream.on("streamEvent", (event: unknown) => {
              const e = event as { type: string; delta?: { type: string; text?: string; thinking?: string; partial_json?: string }; content_block?: { type: string; id?: string; name?: string }; index?: number };
              if (e.type === "content_block_delta") {
                if (e.delta?.type === "text_delta" && e.delta.text) {
                  emit.single({ type: "text_delta", text: e.delta.text });
                } else if (
                  streamThinkEnabled &&
                  e.delta?.type === "thinking_delta" &&
                  e.delta.thinking
                ) {
                  accumulatedThinking += e.delta.thinking;
                  emit.single({ type: "thinking_delta", thinking: e.delta.thinking });
                } else if (
                  !useAdapterNormalization &&
                  e.delta?.type === "input_json_delta" &&
                  e.delta.partial_json
                ) {
                  emitToolUseDelta(emit, e.delta.partial_json);
                }
              } else if (e.type === "content_block_start") {
                if (
                  !useAdapterNormalization &&
                  e.content_block?.type === "tool_use" &&
                  e.content_block.id &&
                  e.content_block.name
                ) {
                  emitToolUseStart(emit, e.content_block.id, e.content_block.name);
                }
              }
            });

            stream.on("finalMessage", (message: unknown) => {
              const msg = message as AnthropicRawResponse;
              const content = msg.content
                .filter(
                  (b: { type: string }): b is { type: "text"; text: string } =>
                    b.type === "text",
                )
                .map((b: { text: string }) => b.text)
                .join("");

              // Adapter-normalized end-of-stream tool-call synthesis. Mirrors
              // the complete() path id-fallback policy: prefer the original
              // tool_use id from the raw response, synthesize only when absent.
              if (useAdapterNormalization) {
                const rawToolUseBlocks = msg.content.filter(
                  (
                    b,
                  ): b is { type: "tool_use"; id: string; name: string; input: unknown } =>
                    b.type === "tool_use",
                );
                const normalized = streamAdapter.parseToolCalls?.(msg, model);
                if (normalized && normalized.length > 0) {
                  for (let i = 0; i < normalized.length; i++) {
                    const tc = normalized[i]!;
                    const id = rawToolUseBlocks[i]?.id ?? `anthropic-tc-${i}`;
                    emitToolUseStart(emit, id, tc.name);
                    emitToolUseDelta(emit, JSON.stringify(tc.arguments));
                  }
                }
              }

              // Cluster B parity (mirrors gemini.ts stream guard): a non-OK
              // stop with no content must surface as a failure, not a silent
              // empty content_complete the kernel reads as a clean finish.
              const hasToolUse = msg.content.some(
                (b: { type: string }) => b.type === "tool_use",
              );
              if (
                (msg.stop_reason === "max_tokens" || msg.stop_reason === "refusal") &&
                content.length === 0 &&
                !hasToolUse
              ) {
                emit.fail(
                  new LLMError({
                    provider: "anthropic",
                    message:
                      msg.stop_reason === "max_tokens"
                        ? "Anthropic stream ended with stop_reason=max_tokens and no content. The output token budget was exhausted before any visible text was emitted — raise maxTokens."
                        : "Anthropic stream ended with stop_reason=refusal and no content. The model declined to respond.",
                  }),
                );
                return;
              }

              // Wave 1.2 — attach the accumulated extended-thinking to the
              // terminal event (symmetry with local.ts + the `thinking_delta`
              // passthrough above). Delta accumulation is authoritative; the
              // block extraction is a fallback for streams that surface the
              // thinking block only on the final message.
              const thinkingBlocks = streamThinkEnabled
                ? accumulatedThinking ||
                  (
                    msg.content as Array<{
                      type: string;
                      thinking?: string;
                    }>
                  )
                    .filter((b) => b.type === "thinking" && b.thinking)
                    .map((b) => b.thinking ?? "")
                    .join("")
                : "";
              emit.single({
                type: "content_complete",
                content,
                ...(thinkingBlocks.length > 0 ? { thinking: thinkingBlocks } : {}),
                // Same mapping as complete(): max_tokens stays max_tokens
                // even after tool_use_start events.
                stopReason: mapStopReason(msg.stop_reason, "anthropic"),
              });
              emit.single({
                type: "usage",
                usage: buildAnthropicTokenUsage(
                  msg.usage,
                  model,
                  config.pricingRegistry,
                  resolveAnthropicCacheTtl(request.model, config),
                ),
              });
              emit.end();
            });

            stream.on("error", (error: unknown) => {
              // Hotfix 0.5-5 (2026-07-07): route stream errors through the
              // shared normalizer (one-line cause, no stack/JSON leak) — the
              // complete() path already does; streams regressed to the raw
              // err.message shape provider-error.ts was built to kill.
              emit.fail(toEffectError(error, "anthropic", model));
            });

            // Our own cancellation (stream interrupted, `signal` fired). The
            // SDK raises an unhandled rejection on abort when no listener is
            // registered, so this no-op listener is load-bearing.
            stream.on("abort", () => {});
          }));
        }),

      completeStructured: (request) =>
        Effect.gen(function* () {
          const jsonSchema = JSONSchema.make(request.outputSchema);
          const schemaStr = JSON.stringify(jsonSchema, null, 2);
          const structuredModel =
            typeof request.model === "string"
              ? request.model
              : (request.model?.model ?? config.defaultModel);
          const structuredAnswerBudget = request.maxTokens ?? config.defaultMaxTokens;
          const structuredCap = resolveCapability("anthropic", structuredModel);
          const structuredThinkEnabled = resolveThinkingEnabled(
            "anthropic",
            structuredModel,
            config.thinking,
            structuredCap.supportsThinkingMode,
            request.thinking,
          );
          // Schema enforcement: a forced call to one tool whose input_schema is
          // the target schema (SDK 0.30.x has no native structured-output
          // parameter). Anthropic rejects a forced tool_choice together with
          // extended thinking, so a thinking call falls back to the
          // prompt + "{" prefill path below, repaired by the parse-retry loop.
          const forcedTool = structuredThinkEnabled
            ? undefined
            : toAnthropicStructuredTool(jsonSchema);

          const messagesWithFormat: LLMMessage[] = [
            ...request.messages,
            {
              role: "user" as const,
              content: forcedTool
                ? ANTHROPIC_STRUCTURED_INSTRUCTION
                : `Respond with ONLY valid JSON matching this schema:\n${schemaStr}\n\nNo markdown, no code fences, just raw JSON.`,
            },
          ];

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
                      content: forcedTool
                        ? anthropicStructuredRepair(lastError)
                        : `That response did not match the schema. Error: ${String(lastError)}. Please try again with valid JSON only.`,
                    },
                  ];

            // Convert; the prompt path also injects an assistant "{" prefill
            // to bias toward JSON output.
            const structuredWire = toAnthropicMessages(msgs, anthropicContentPolicy(structuredModel));
            yield* emitContentDegradations("anthropic", structuredModel, structuredWire.degraded);
            const anthropicMsgs = forcedTool
              ? structuredWire.messages
              : [...structuredWire.messages, { role: "assistant" as const, content: "{" }];
            const structuredReserve = reserveThinkingBudget(
              structuredAnswerBudget,
              structuredCap.supportsThinkingMode,
              {
                ...(config.thinkingOptions ?? {}),
                enabled: structuredThinkEnabled,
              },
            );

            const completeResult = yield* Effect.tryPromise({
              try: async (signal) => {
                const client = await getClient();
                return client.messages.create({
                  model: structuredModel,
                  // F1: clamp the final wire value — mirrors complete().
                  max_tokens: clampOutputBudget(
                    structuredReserve !== undefined
                      ? structuredAnswerBudget + structuredReserve
                      : structuredAnswerBudget,
                    structuredCap,
                  ),
                  // Automatic prompt caching — see the "Prompt caching
                  // (automatic)" note above `toAnthropicMessages`.
                  cache_control: anthropicCacheControl({
                    anthropicCacheTtl: resolveAnthropicCacheTtl(request.model, config),
                  }),
                  system: request.systemPrompt,
                  messages: anthropicMsgs,
                  ...(forcedTool ? anthropicStructuredToolFields(forcedTool) : {}),
                  ...buildAnthropicThinkingBody(
                    structuredModel,
                    structuredReserve,
                    config.thinkingOptions?.effort,
                    anthropicRequestTemperature(
                      structuredCap,
                      request.temperature ?? config.defaultTemperature,
                    ),
                  ),
                }, { signal });
              },
              catch: (error) => toEffectError(error, "anthropic", structuredModel),
            });

            const raw = completeResult as AnthropicRawResponse;
            // F8: same pricing as complete()/stream() (user registry + PriceBook).
            const response = mapAnthropicResponse(
              raw,
              structuredModel,
              config.pricingRegistry,
              resolveAnthropicCacheTtl(request.model, config),
            );
            const stopReason = reportedStopReason(raw.stop_reason, "anthropic");
            const thinkingChars = anthropicThinkingChars(completeResult);

            // Forced path: the tool input is the answer (plain text when the
            // call is missing, so the parse-retry loop surfaces the miss).
            // Prompt path: prepend the "{" prefill back to the response content.
            return {
              content: forcedTool
                ? (structuredToolInputJson(raw.content, forcedTool.wrapped) ?? response.content)
                : "{" + response.content,
              usage: response.usage,
              ...(stopReason !== undefined ? { stopReason } : {}),
              ...(thinkingChars !== undefined ? { thinkingChars } : {}),
            };
              }),
          });
        }),

      embed: (texts, model) =>
        Effect.tryPromise({
          try: async () => {
            const embeddingModel = model ?? config.embeddingConfig.model;
            const embProvider = config.embeddingConfig.provider;

            if (embProvider === "openai") {
              const { default: OpenAI } = await import("openai");
              const sdkFetch = proxyFetch();
              const openaiClient = new OpenAI({
                apiKey: config.openaiApiKey,
                ...(sdkFetch ? { fetch: sdkFetch } : {}),
              });
              const batchSize = config.embeddingConfig.batchSize ?? 100;
              const results: number[][] = [];

              for (let i = 0; i < texts.length; i += batchSize) {
                const batch = texts.slice(i, i + batchSize);
                const response = await openaiClient.embeddings.create({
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
            }

            // Ollama embeddings
            const endpoint =
              config.ollamaEndpoint ?? "http://localhost:11434";
            return Promise.all(
              [...texts].map(async (text) => {
                const res = await providerFetch(`${endpoint}/api/embed`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    model: embeddingModel,
                    input: text,
                  }),
                });
                const data = (await res.json()) as {
                  embeddings: number[][];
                };
                return data.embeddings[0]!;
              }),
            );
          },
          catch: (error) =>
            new LLMError({
              message: `Embedding failed: ${error}`,
              provider: "anthropic",
              cause: error,
            }),
        }),

      countTokens: (messages) =>
        Effect.gen(function* () {
          return yield* estimateTokenCount(messages);
        }),

      getModelConfig: () =>
        Effect.succeed({
          provider: "anthropic" as const,
          model: config.defaultModel,
        }),

      getStructuredOutputCapabilities: () =>
        Effect.succeed({
          // completeStructured forces one tool call whose input_schema is the
          // target schema (./anthropic-structured.ts), so the structured
          // pipeline's native layer runs for Anthropic. Calls with extended
          // thinking on use the prompt + "{" prefill path instead.
          nativeJsonMode: true,
          jsonSchemaEnforcement: true,
          prefillSupport: true,
          grammarConstraints: false,
        }),

      capabilities: () =>
        Effect.succeed({
          supportsToolCalling: true,
          supportsStreaming: true,
          supportsStructuredOutput: true,
          supportsLogprobs: false,
          // Image blocks pass through natively (wire mapping unchanged).
          inputModalities: ["text", "image"],
        } satisfies ProviderCapabilities),
    });
  }),
);

// ─── Anthropic Response Mapping ───

type AnthropicRawResponse = {
  content: Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
  >;
  stop_reason: string;
  usage: AnthropicWireUsage;
  model: string;
};

/**
 * Characters of extended-thinking text in a raw Messages response (`thinking`
 * blocks), or `undefined` when it has none. `redacted_thinking` blocks carry
 * no readable text and are not counted.
 */
const anthropicThinkingChars = (raw: unknown): number | undefined => {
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

const buildAnthropicTokenUsage = (
  wireUsage: AnthropicWireUsage,
  model: string,
  registry?: PricingRegistry,
  cacheTtl?: "5m" | "1h",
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
    ...costFields("anthropic", model, billable, registry),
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

const mapAnthropicResponse = (
  response: AnthropicRawResponse,
  model: string,
  registry?: PricingRegistry,
  cacheTtl?: "5m" | "1h",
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
    model,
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
  const adapterParsed = providerAdapter.parseToolCalls?.(response, model);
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

  return {
    content: textContent,
    stopReason,
    usage: buildAnthropicTokenUsage(response.usage, model, registry, cacheTtl),
    model: response.model ?? model,
    // A max_tokens stop with a tool_use block: the last call may be cut.
    toolCalls: toolCalls.length > 0 ? markCutOffToolCalls(toolCalls, stopReason) : undefined,
  };
};
