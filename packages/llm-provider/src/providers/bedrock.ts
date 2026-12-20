import { Effect, Layer, JSONSchema } from "effect";
import { LLMService } from "../llm-service.js";
import { LLMConfig } from "../llm-config.js";
import type { ProviderCapabilities } from "../capabilities.js";
import { LLMError, LLMTimeoutError } from "../errors.js";
import type { LLMErrors } from "../errors.js";
import { mapProviderError } from "../provider-error.js";
import { runStructuredParseWithRetry } from "../structured-parse-retry.js";
import type { LLMMessage, StreamEvent } from "../types.js";
import { estimateTokenCount } from "../token-counter.js";
import { retryStreamBeforeFirstEmission, withRetryAndTimeout } from "../retry.js";
import { abortableStreamAsync, emitToolUseDelta, emitToolUseStart } from "../streaming-helpers.js";
import { selectAdapter } from "../adapter.js";
import { resolveCloudTimeoutMs } from "../params/cloud-timeout.js";
import { reportedStopReason } from "../params/stop-reason.js";
import { emitContentDegradations } from "../content-parts.js";
import { anthropicThinkingPreference } from "./tool-choice.js";
import { nonOkStopError } from "./non-ok-stop.js";
import {
  ANTHROPIC_STRUCTURED_INSTRUCTION,
  anthropicStructuredRepair,
  anthropicStructuredToolFields,
  structuredToolInputJson,
  toAnthropicStructuredTool,
} from "./anthropic-structured.js";
import {
  anthropicThinkingChars,
  buildAnthropicTokenUsage,
  mapAnthropicResponse,
  type AnthropicRawResponse,
} from "./anthropic-response.js";
import { resolveAnthropicCacheTtl } from "./anthropic.js";
import { makeEventStreamDecoder } from "./bedrock-eventstream.js";
import { bedrockException, makeBedrockTransport } from "./bedrock-transport.js";
import {
  assembleStreamResponse,
  buildBedrockBody,
  foldStreamEvent,
  isBedrockClaudeId,
  newStreamState,
} from "./bedrock-wire.js";

// Amazon Bedrock provider (Anthropic Claude over InvokeModel). One module per
// concern: ./bedrock-wire (body + stream fold), ./bedrock-transport (endpoint,
// SigV4/bearer auth, errors), ./bedrock-credentials (AWS chain),
// ./bedrock-sigv4, ./bedrock-eventstream (binary stream framing).

const unsupportedModel = (model: string): LLMError =>
  new LLMError({
    provider: "bedrock",
    message:
      `Model "${model}" is not an Anthropic Claude model id. The bedrock provider speaks the Claude Messages ` +
      `format (e.g. "us.anthropic.claude-sonnet-4-6"); other Bedrock model families use different wire formats.`,
  });

const modelOf = (request: { readonly model?: string | { readonly model?: string } }, fallback: string): string =>
  typeof request.model === "string" ? request.model : (request.model?.model ?? fallback);

const decoder = new TextDecoder();

/** The Anthropic stream event inside a Bedrock `chunk` payload `{ "bytes": "<base64>" }`. */
const parseChunkPayload = (payload: Uint8Array): unknown => {
  try {
    const wrapped = JSON.parse(decoder.decode(payload)) as { bytes?: string };
    return wrapped.bytes === undefined ? undefined : JSON.parse(Buffer.from(wrapped.bytes, "base64").toString("utf8"));
  } catch {
    return undefined;
  }
};

const frameMessage = (payload: Uint8Array): string => {
  const text = decoder.decode(payload);
  try {
    const json = JSON.parse(text) as { message?: unknown };
    if (typeof json.message === "string") return json.message;
  } catch {
    // not JSON
  }
  return text || "stream error";
};

/** Amazon Bedrock (Anthropic Claude) provider layer. */
export const BedrockProviderLive = Layer.effect(
  LLMService,
  Effect.gen(function* () {
    const config = yield* LLMConfig;
    const transport = makeBedrockTransport(config);

    return LLMService.of({
      complete: (request) => {
        const timeoutMs = resolveCloudTimeoutMs(request, config);
        return Effect.gen(function* () {
          const model = modelOf(request, config.defaultModel);
          if (!isBedrockClaudeId(model)) return yield* Effect.fail(unsupportedModel(model));
          const cacheTtl = resolveAnthropicCacheTtl(request.model, config);
          const built = buildBedrockBody({
            model,
            messages: request.messages,
            systemPrompt: request.systemPrompt,
            maxTokens: request.maxTokens,
            temperature: request.temperature,
            stopSequences: request.stopSequences,
            tools: request.tools,
            toolChoiceRequest: request,
            thinking: anthropicThinkingPreference(request),
            stableMessageCount: request.stableMessageCount,
            cacheTtl,
            config,
          });
          yield* emitContentDegradations("bedrock", model, built.degraded);

          const sent = yield* Effect.tryPromise({
            try: (signal) =>
              transport.send({ operation: "invoke", model, body: JSON.stringify(built.body), signal }),
            catch: (error) => mapProviderError(error, "bedrock", model),
          });
          if (!sent.ok) return yield* Effect.fail(sent.error);
          const raw = (yield* Effect.tryPromise({
            try: () => sent.response.json(),
            catch: (error) => mapProviderError(error, "bedrock", model),
          })) as AnthropicRawResponse;

          const mapped = mapAnthropicResponse(raw, model, config.pricingRegistry, cacheTtl, "bedrock", built.adapterModel);
          const hasContent = (mapped.content?.length ?? 0) > 0 || (mapped.toolCalls?.length ?? 0) > 0;
          if ((raw.stop_reason === "max_tokens" || raw.stop_reason === "refusal") && !hasContent) {
            return yield* Effect.fail(
              nonOkStopError({
                provider: "bedrock",
                via: "response",
                stopReason: raw.stop_reason,
                maxTokens: built.maxTokens,
                outputTokens: raw.usage.output_tokens,
              }),
            );
          }
          return mapped;
        }).pipe((effect) =>
          withRetryAndTimeout(effect, {
            timeoutMs,
            onTimeout: () =>
              new LLMTimeoutError({ message: "LLM request timed out", provider: "bedrock", timeoutMs }),
          }),
        );
      },

      stream: (request) =>
        Effect.gen(function* () {
          const model = modelOf(request, config.defaultModel);
          if (!isBedrockClaudeId(model)) return yield* Effect.fail(unsupportedModel(model));
          const cacheTtl = resolveAnthropicCacheTtl(request.model, config);
          // Tools go on the stream body too: dropping them from stream() is a
          // silent tool-call loss (provider-streaming skill).
          const built = buildBedrockBody({
            model,
            messages: request.messages,
            systemPrompt: request.systemPrompt,
            maxTokens: request.maxTokens,
            temperature: request.temperature,
            tools: request.tools,
            toolChoiceRequest: request,
            thinking: anthropicThinkingPreference(request),
            stableMessageCount: request.stableMessageCount,
            cacheTtl,
            config,
          });
          yield* emitContentDegradations("bedrock", model, built.degraded);
          const payload = JSON.stringify(built.body);

          const { adapter } = selectAdapter({ supportsToolCalling: true }, "frontier", built.adapterModel);
          const bufferToolCalls = typeof adapter.parseToolCalls === "function";

          return retryStreamBeforeFirstEmission(
            abortableStreamAsync<StreamEvent, LLMErrors>((emit, signal) => {
              const state = newStreamState();
              const frames = makeEventStreamDecoder();
              let finished = false;

              const fail = (error: LLMErrors): void => {
                if (finished || signal.aborted) return;
                finished = true;
                emit.fail(error);
              };

              const finish = (): void => {
                if (finished) return;
                finished = true;
                const msg = assembleStreamResponse(state, model);
                if (bufferToolCalls) {
                  const normalized = adapter.parseToolCalls?.(msg, built.adapterModel);
                  const rawToolUse = msg.content.filter(
                    (b): b is { type: "tool_use"; id: string; name: string; input: unknown } => b.type === "tool_use",
                  );
                  for (let i = 0; i < (normalized?.length ?? 0); i++) {
                    const tc = normalized![i]!;
                    emitToolUseStart(emit, rawToolUse[i]?.id ?? `bedrock-tc-${i}`, tc.name);
                    emitToolUseDelta(emit, JSON.stringify(tc.arguments));
                  }
                }
                const content = msg.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("");
                const hasToolUse = msg.content.some((b) => b.type === "tool_use");
                if ((msg.stop_reason === "max_tokens" || msg.stop_reason === "refusal") && content.length === 0 && !hasToolUse) {
                  emit.fail(
                    nonOkStopError({
                      provider: "bedrock",
                      via: "stream",
                      stopReason: msg.stop_reason,
                      maxTokens: built.maxTokens,
                      outputTokens: msg.usage.output_tokens,
                    }),
                  );
                  return;
                }
                emit.single({
                  type: "content_complete",
                  content,
                  ...(built.thinkEnabled && state.thinking.length > 0 ? { thinking: state.thinking } : {}),
                });
                emit.single({ type: "usage", usage: buildAnthropicTokenUsage(msg.usage, model, config.pricingRegistry, cacheTtl, "bedrock") });
                emit.end();
              };

              const run = async (): Promise<void> => {
                const sent = await transport.send({
                  operation: "invoke-with-response-stream",
                  model,
                  body: payload,
                  signal,
                });
                if (!sent.ok) return fail(sent.error);
                const reader = sent.response.body?.getReader();
                if (reader === undefined) return fail(new LLMError({ provider: "bedrock", message: "Bedrock returned no response body for the stream." }));
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const pushed = frames.push(value);
                  for (const frame of pushed.frames) {
                    const exception = frame.headers[":exception-type"];
                    if (frame.headers[":message-type"] === "exception" || exception !== undefined) {
                      return fail(bedrockException(exception, frameMessage(frame.payload), undefined, model));
                    }
                    const event = parseChunkPayload(frame.payload);
                    if (typeof event !== "object" || event === null) continue;
                    for (const out of foldStreamEvent(state, event, {
                      thinking: built.thinkEnabled,
                      bufferToolCalls,
                    })) {
                      emit.single(out);
                    }
                    if (state.done) return finish();
                  }
                  if (pushed.error !== undefined) {
                    return fail(new LLMError({ provider: "bedrock", message: `Bedrock stream was corrupt: ${pushed.error}.` }));
                  }
                }
                if (state.done) return finish();
                return fail(new LLMError({ provider: "bedrock", message: "Bedrock stream ended before message_stop." }));
              };

              run().catch((error: unknown) => fail(mapProviderError(error, "bedrock", model)));
            }),
          );
        }),

      completeStructured: (request) =>
        Effect.gen(function* () {
          const jsonSchema = JSONSchema.make(request.outputSchema);
          const schemaStr = JSON.stringify(jsonSchema, null, 2);
          const model = modelOf(request, config.defaultModel);
          if (!isBedrockClaudeId(model)) return yield* Effect.fail(unsupportedModel(model));
          const cacheTtl = resolveAnthropicCacheTtl(request.model, config);
          // Same schema enforcement as the Anthropic adapter: a forced call to
          // one tool whose input_schema is the target schema; extended thinking
          // rejects a forced tool_choice, so a thinking call uses the prompt +
          // "{" prefill path, repaired by the parse-retry loop.
          const probe = buildBedrockBody({ model, messages: [], thinking: request.thinking, config });
          const forcedTool = probe.thinkEnabled ? undefined : toAnthropicStructuredTool(jsonSchema);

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
                        { role: "assistant" as const, content: String(lastError) },
                        {
                          role: "user" as const,
                          content: forcedTool
                            ? anthropicStructuredRepair(lastError)
                            : `That response did not match the schema. Error: ${String(lastError)}. Please try again with valid JSON only.`,
                        },
                      ];
                const built = buildBedrockBody({
                  model,
                  messages: msgs,
                  systemPrompt: request.systemPrompt,
                  maxTokens: request.maxTokens,
                  temperature: request.temperature,
                  thinking: request.thinking,
                  stableMessageCount: request.stableMessageCount,
                  cacheTtl,
                  extra: forcedTool ? anthropicStructuredToolFields(forcedTool) : undefined,
                  wireMessages: forcedTool ? undefined : (wire) => [...wire, { role: "assistant" as const, content: "{" }],
                  config,
                });
                yield* emitContentDegradations("bedrock", model, built.degraded);
                const sent = yield* Effect.tryPromise({
                  try: (signal) => transport.send({ operation: "invoke", model, body: JSON.stringify(built.body), signal }),
                  catch: (error) => mapProviderError(error, "bedrock", model),
                });
                if (!sent.ok) return yield* Effect.fail(sent.error);
                const raw = (yield* Effect.tryPromise({
                  try: () => sent.response.json(),
                  catch: (error) => mapProviderError(error, "bedrock", model),
                })) as AnthropicRawResponse;
                const response = mapAnthropicResponse(raw, model, config.pricingRegistry, cacheTtl, "bedrock", built.adapterModel);
                const stopReason = reportedStopReason(raw.stop_reason, "anthropic");
                const thinkingChars = anthropicThinkingChars(raw);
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

      // Bedrock embeddings (Titan, Cohere) use other wire formats and are out
      // of scope for this adapter: configure embeddings via openai or ollama.
      embed: () =>
        Effect.fail(
          new LLMError({
            provider: "bedrock",
            message:
              "The bedrock provider does not serve embeddings. Configure an embedding provider (openai or ollama) for memory and semantic features.",
          }),
        ),

      countTokens: (messages) =>
        Effect.gen(function* () {
          return yield* estimateTokenCount(messages);
        }),

      getModelConfig: () => Effect.succeed({ provider: "bedrock" as const, model: config.defaultModel }),

      getStructuredOutputCapabilities: () =>
        Effect.succeed({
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
          inputModalities: ["text", "image"],
        } satisfies ProviderCapabilities),
    });
  }),
);
