import { Effect, JSONSchema, Layer } from "effect";
import { LLMService } from "../llm-service.js";
import { LLMConfig } from "../llm-config.js";
import type { ProviderCapabilities } from "../capabilities.js";
import { LLMError, LLMTimeoutError } from "../errors.js";
import type { LLMErrors } from "../errors.js";
import { mapProviderError } from "../provider-error.js";
import { runStructuredParseWithRetry } from "../structured-parse-retry.js";
import type { CompletionRequest, LLMMessage, StreamEvent } from "../types.js";
import { isToolCallRequired } from "../tool-protocol.js";
import { emitContentDegradations, resolveContentPolicy } from "../content-parts.js";
import { estimateTokenCount } from "../token-counter.js";
import { retryStreamBeforeFirstEmission, withRetryAndTimeout } from "../retry.js";
import { abortableStreamAsync } from "../streaming-helpers.js";
import { resolveCapability } from "../capability-resolver.js";
import { resolveCloudTimeoutMs } from "../params/cloud-timeout.js";
import {
  AI_SDK_INPUT_MODALITIES,
  toAiSdkPrompt,
  toAiSdkTools,
  type AiSdkLanguageModel,
  type AiSdkPromptMessageV3,
  type AiSdkPromptMessageV4,
} from "./ai-sdk-messages.js";
import { finishReasonKind, makeStreamMapper, toCompletionResponse } from "./ai-sdk-stream.js";

/**
 * Vercel AI SDK bridge provider: drives any AI SDK `LanguageModelV3` (AI SDK 6)
 * or `LanguageModelV4` (AI SDK 7) — Bedrock, Mistral, Cohere, Azure OpenAI,
 * Vertex, ... — as an RA `LLMService`.
 *
 * Configuration: `.withProvider("ai-sdk", { model: bedrock("anthropic.claude-...") })`.
 * The model instance carries its own credentials and endpoint, so the bridge
 * reads no API key. Native tool calls map both ways and the healing pipeline
 * stays on RA's side. Native adapters remain for providers where RA does more
 * (Anthropic cache breakpoints, Ollama call facts).
 */

/** Spec versions the bridge can drive. Others fail at layer build with the fix named. */
const SUPPORTED_SPECS = new Set(["v3", "v4"]);

/**
 * The raw error as the shared mapper reads it. AI SDK errors name the HTTP
 * status `statusCode` (read already) and the response headers `responseHeaders`,
 * where the mapper looks for `headers` (a 429's `retry-after`).
 */
export const normalizeAiSdkError = (error: unknown): unknown => {
  if (typeof error !== "object" || error === null) return error;
  const e = error as { readonly responseHeaders?: Record<string, string>; readonly headers?: Record<string, string> };
  return e.responseHeaders !== undefined && e.headers === undefined
    ? Object.assign(Object.create(error) as object, { headers: e.responseHeaders })
    : error;
};

const callOptions = <P extends AiSdkPromptMessageV3[] | AiSdkPromptMessageV4[]>(
  request: CompletionRequest,
  prompt: P,
  defaults: { readonly maxTokens: number; readonly temperature: number; readonly seed?: number },
  abortSignal: AbortSignal | undefined,
) => {
  const hasTools = request.tools !== undefined && request.tools.length > 0;
  const seed = request.seed ?? defaults.seed;
  return {
    prompt,
    maxOutputTokens: request.maxTokens ?? defaults.maxTokens,
    temperature: request.temperature ?? defaults.temperature,
    ...(request.stopSequences ? { stopSequences: [...request.stopSequences] } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(hasTools ? { tools: toAiSdkTools(request.tools ?? []) } : {}),
    ...(hasTools && isToolCallRequired(request) ? { toolChoice: { type: "required" as const } } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  };
};

/**
 * A service whose every model call fails with `message` (layer build stays
 * infallible, like every provider layer; the run's error boundary reports it).
 */
const unusableService = (modelId: string, message: string) => {
  const fail = Effect.fail(new LLMError({ message, provider: "ai-sdk" }));
  return LLMService.of({
    complete: () => fail,
    stream: () => fail,
    completeStructured: () => fail,
    embed: () => fail,
    countTokens: (messages) => estimateTokenCount(messages),
    getModelConfig: () => Effect.succeed({ provider: "ai-sdk" as const, model: modelId }),
    getStructuredOutputCapabilities: () =>
      Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
    capabilities: () =>
      Effect.succeed({
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsStructuredOutput: true,
        supportsLogprobs: false,
      } satisfies ProviderCapabilities),
  });
};

export const AiSdkProviderLive = Layer.effect(
  LLMService,
  Effect.gen(function* () {
    const config = yield* LLMConfig;
    const model: AiSdkLanguageModel | undefined = config.providerConfig?.languageModel;
    if (model === undefined) {
      return unusableService(
        "unconfigured",
        'Provider "ai-sdk" needs a model instance. Fix: .withProvider("ai-sdk", { model: bedrock("anthropic.claude-...") }) (any @ai-sdk/* provider factory).',
      );
    }
    if (!SUPPORTED_SPECS.has(model.specificationVersion as string)) {
      return unusableService(
        model.modelId,
        `Provider "ai-sdk" drives AI SDK language models of spec "v3" or "v4"; "${model.modelId}" implements "${String(model.specificationVersion)}". Fix: use an @ai-sdk/* provider package built for ai@6 (LanguageModelV3) or ai@7 (LanguageModelV4).`,
      );
    }
    const modelId = model.modelId;
    const toEffectError = (error: unknown): LLMErrors =>
      mapProviderError(normalizeAiSdkError(error), "ai-sdk", modelId);
    const cap = resolveCapability("ai-sdk", modelId);
    const policy = resolveContentPolicy(AI_SDK_INPUT_MODALITIES, cap);
    const defaults = {
      maxTokens: config.defaultMaxTokens,
      temperature: config.defaultTemperature,
      ...(config.defaultSeed !== undefined ? { seed: config.defaultSeed } : {}),
    };

    /** Map the request to a spec-appropriate prompt, emit degradations, and run `doGenerate`. */
    const runGenerate = (request: CompletionRequest) =>
      Effect.gen(function* () {
        if (model.specificationVersion === "v3") {
          const mapped = toAiSdkPrompt(request.messages, request.systemPrompt, policy, "v3");
          yield* emitContentDegradations("ai-sdk", modelId, mapped.degraded);
          return yield* Effect.tryPromise({
            // `signal` fires when the fiber is interrupted, cancelling the request.
            try: (signal) => Promise.resolve(model.doGenerate(callOptions(request, mapped.prompt, defaults, signal))),
            catch: toEffectError,
          });
        }
        const mapped = toAiSdkPrompt(request.messages, request.systemPrompt, policy, "v4");
        yield* emitContentDegradations("ai-sdk", modelId, mapped.degraded);
        return yield* Effect.tryPromise({
          // `signal` fires when the fiber is interrupted, cancelling the request.
          try: (signal) => Promise.resolve(model.doGenerate(callOptions(request, mapped.prompt, defaults, signal))),
          catch: toEffectError,
        });
      });

    /** Map the request to a spec-appropriate prompt, emit degradations, and return a `doStream` starter. */
    const prepareStreamStarter = (request: CompletionRequest) =>
      Effect.gen(function* () {
        if (model.specificationVersion === "v3") {
          const mapped = toAiSdkPrompt(request.messages, request.systemPrompt, policy, "v3");
          yield* emitContentDegradations("ai-sdk", modelId, mapped.degraded);
          return (signal: AbortSignal) => model.doStream(callOptions(request, mapped.prompt, defaults, signal));
        }
        const mapped = toAiSdkPrompt(request.messages, request.systemPrompt, policy, "v4");
        yield* emitContentDegradations("ai-sdk", modelId, mapped.degraded);
        return (signal: AbortSignal) => model.doStream(callOptions(request, mapped.prompt, defaults, signal));
      });

    return LLMService.of({
      complete: (request) => {
        const timeoutMs = resolveCloudTimeoutMs(request, config);
        return Effect.gen(function* () {
          const result = yield* runGenerate(request);
          return toCompletionResponse(result, model, config.pricingRegistry);
        }).pipe((effect) =>
          withRetryAndTimeout(effect, {
            timeoutMs,
            onTimeout: () => new LLMTimeoutError({ message: "LLM request timed out", provider: "ai-sdk", timeoutMs }),
          }),
        );
      },

      stream: (request) =>
        Effect.gen(function* () {
          // Same options as complete(): tools ride on the streaming call too.
          const startStream = yield* prepareStreamStarter(request);
          return retryStreamBeforeFirstEmission(
            abortableStreamAsync<StreamEvent, LLMErrors>((emit, signal) => {
              const run = async () => {
                try {
                  const { stream } = await startStream(signal);
                  const reader = stream.getReader();
                  const mapper = makeStreamMapper(model, config.pricingRegistry);
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const out = mapper.push(value);
                    for (const event of out.events) emit.single(event);
                    if (out.error !== undefined) {
                      emit.fail(toEffectError(out.error));
                      return;
                    }
                  }
                  for (const event of mapper.finish()) emit.single(event);
                  emit.end();
                } catch (error) {
                  // Our own cancellation, not a provider fault.
                  if (signal.aborted) return;
                  emit.fail(toEffectError(error));
                }
              };
              void run();
            }),
          );
        }),

      completeStructured: (request) =>
        Effect.gen(function* () {
          const schemaStr = JSON.stringify(JSONSchema.make(request.outputSchema), null, 2);
          const withFormat: LLMMessage[] = [
            ...request.messages,
            {
              role: "user" as const,
              content: `\nRespond with ONLY valid JSON matching this schema:\n${schemaStr}\n\nNo markdown, no code fences, just raw JSON.`,
            },
          ];
          return yield* runStructuredParseWithRetry({
            outputSchema: request.outputSchema,
            schemaStr,
            maxRetries: request.maxParseRetries ?? 2,
            runAttempt: ({ attempt, lastError }) =>
              Effect.gen(function* () {
                const messages: LLMMessage[] =
                  attempt === 0
                    ? withFormat
                    : [
                        ...withFormat,
                        { role: "assistant" as const, content: String(lastError) },
                        {
                          role: "user" as const,
                          content: `That response was not valid JSON. The parse error was: ${String(lastError)}. Please try again with valid JSON only.`,
                        },
                      ];
                const attemptRequest: CompletionRequest = { ...request, messages, tools: undefined };
                const result = yield* runGenerate(attemptRequest);
                const response = toCompletionResponse(result, model, config.pricingRegistry);
                return {
                  content: response.content,
                  usage: response.usage,
                  ...(finishReasonKind(result.finishReason) === "length" ? { stopReason: "max_tokens" } : {}),
                  ...(response.thinking !== undefined ? { thinkingChars: response.thinking.length } : {}),
                };
              }),
          });
        }),

      embed: () =>
        Effect.fail(
          new LLMError({
            message: `Provider "ai-sdk" drives a language model (${modelId}); it cannot embed. Fix: configure embeddings with a native provider (.withMemory / embeddingConfig).`,
            provider: "ai-sdk",
          }),
        ),

      countTokens: (messages) => estimateTokenCount(messages),

      getModelConfig: () => Effect.succeed({ provider: "ai-sdk" as const, model: modelId }),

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
          inputModalities: AI_SDK_INPUT_MODALITIES,
        } satisfies ProviderCapabilities),
    });
  }),
);
