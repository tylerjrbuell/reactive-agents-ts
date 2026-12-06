/**
 * Think phase — stream init + consumption stage.
 *
 * `handleThinking`'s stream stage, moved verbatim from `think.ts` (#219 /
 * HS-249 decomposition). Initializes the gateway stream (provider failure
 * → explained `ExecutionError` → `terminatedBy: "llm_error"`, unchanged);
 * then consumes it — the one closure that owns text/thinking/usage/
 * logprobs/tool-call/stop-reason accumulation, the FiberRef text-delta
 * callback (W1.3 thinking-channel rules preserved verbatim), and the
 * consumed stream record the normalization stage hydrates. Both failure
 * shapes return `_tag: "failed"` with the failed state; the success shape
 * returns `_tag: "consumed"` with the accumulated record.
 */
import { Effect, Either, Option, Stream } from "effect";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import { getRunSlot, streamSinkSlot } from "@reactive-agents/core/internal/run-scope";
import { ExecutionError } from "../../../errors/errors.js";
import { explainProviderError } from "./provider-error-explain.js";
import { gatewayStream } from "../../llm-gateway.js";
import { describeLlmFailure, IN_BAND_STREAM_ERROR_CLASS } from "../../utils/llm-failure.js";
import { transitionState, type KernelState, type KernelContext } from "../../../kernel/state/kernel-state.js";
import { noteThinkingSuppressed } from "./final-turn-thinking.js";

/** Locals {@link consumeThinkStream} needs from `handleThinking`. */
export interface ConsumeThinkStreamParams {
  /** The prepared request state (`buildThinkRequest` payload). */
  readonly state: KernelState
  /** The prepared, unexecuted gateway stream effect (`buildThinkRequest`). */
  readonly llmStreamEffect: ReturnType<typeof gatewayStream>
  readonly context: KernelContext
}

/** What a failed attempt had streamed before it failed (all dropped with it). */
export interface DiscardedStream {
  /** Characters of answer text, already forwarded to the text-delta sink. */
  readonly textChars: number;
  /** Characters of provider thinking (never forwarded). */
  readonly thinkingChars: number;
  /** Tool calls begun on the stream. */
  readonly toolCalls: number;
}

const NOTHING_STREAMED: DiscardedStream = { textChars: 0, thinkingChars: 0, toolCalls: 0 };

/**
 * Initialize and consume the LLM stream. Single failure path for both the
 * init and consume phases (`terminatedBy: "llm_error"`); single termination
 * ownership is preserved — no other stage may finalize here.
 */
export function consumeThinkStream(params: ConsumeThinkStreamParams) {
  return Effect.gen(function* () {
    const { llmStreamEffect, context } = params;
    let state = params.state;
    const { input } = context;
    const strategy = state.strategy;
    const streamInit = yield* Effect.either(
      llmStreamEffect.pipe(
        Effect.mapError(
          (err) => {
            const rawMessage =
              err && typeof err === "object" && "message" in err
                ? (err as { message: string }).message
                : String(err);
            const explained = explainProviderError(
              rawMessage,
              input.providerName,
              input.modelId,
            );
            return new ExecutionError({
              strategy,
              message: `LLM stream failed at iteration ${state.iteration}: ${explained}`,
              step: state.iteration,
              cause: err,
            });
          },
        ),
      ),
    );

    if (Either.isLeft(streamInit)) {
      // An init failure never reached the stream, so no provider stream retry ran.
      return { _tag: "failed" as const, cause: streamInit.left.cause, discarded: NOTHING_STREAMED, failedBeforeFirstEvent: false, state: transitionState(state, {
        status: "failed" as const,
        error: streamInit.left.message,
        output: null,
        meta: {
          ...state.meta,
          terminatedBy: "llm_error",
          errorClass: describeLlmFailure(streamInit.left.cause).errorClass,
        },
      }) };
    }

    const llmStream = streamInit.right;

    // Accumulate content + emit text deltas via FiberRef callback
    let accumulatedContent = "";
    // W1.3 thinking-channel consumption: accumulate the provider's internal
    // reasoning (StreamEvent `thinking_delta` chunks, or the full accumulated
    // text reported once on `content_complete.thinking`). Presence is NOT
    // consent (W1.2 ruling): on thinking-capable models this channel flows
    // even with no thinking config, so it is always-possible input here.
    // Zero new parsing — the value is handed untouched to
    // `thoughtResponse.thinking`, where the existing providerThinking /
    // rescueFromThinking / lastThinking machinery below consumes it.
    let accumulatedThinking = "";
    // Halves are optional on a provider usage event (absent = unsplit, unknown).
    // estimatedCost absent = price unknown (no usage event, or an unpriced model).
    let accumulatedUsage: { inputTokens?: number; outputTokens?: number; totalTokens: number; estimatedCost?: number } = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    let accumulatedLogprobs: { token: string; logprob: number; topLogprobs?: readonly { token: string; logprob: number }[] }[] = [];
    // Native FC: accumulate tool_use blocks from stream events
    let accumulatedToolCalls: { id: string; name: string; input: string }[] = [];
    let accumulatedStopReason: string = "end_turn";

    const textDeltaCb = (yield* getRunSlot(streamSinkSlot)).current;

    let streamConsumeError: string | undefined;
    let streamConsumeErrorClass: string | undefined;
    // The raw failure value (typed provider error), for the recoverable-failure
    // seam (think-call-recovery.ts), which keys its retry on the error class.
    let streamConsumeCause: unknown;
    // Events of every kind this attempt received. A built-in provider re-sends a
    // retryable stream failure only before its first event, so zero events on a
    // failed stream means its retry schedule already ran (think-call-recovery.ts).
    let eventsSeen = 0;
    yield* Stream.runForEach(llmStream, (event) =>
      Effect.gen(function* () {
        eventsSeen++;
        if (event.type === "text_delta") {
          accumulatedContent += event.text;
          if (textDeltaCb) {
            yield* textDeltaCb(event.text).pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/capabilities/reason/think.ts:342", tag: errorTag(err) })));
          }
        } else if (event.type === "thinking_delta") {
          // W1.3 — internal-reasoning chunk (qwen3 `thinking` stream under
          // Ollama, Anthropic extended-thinking blocks). Accumulated verbatim;
          // never forwarded to the user-facing textDeltaCb.
          accumulatedThinking += event.thinking;
        } else if (event.type === "content_complete") {
          accumulatedContent = event.content;
          // Providers that report the full accumulated thinking once here
          // (streaming symmetry with CompletionResponse.thinking) overwrite
          // the delta-sum — they are the authoritative copy. Absent → keep
          // whatever the deltas accumulated.
          if (event.thinking !== undefined && event.thinking.length > 0) {
            accumulatedThinking = event.thinking;
          }
          // Extract stop reason from content_complete event if present
          if ("stopReason" in event && typeof (event as Record<string, unknown>).stopReason === "string") {
            accumulatedStopReason = (event as Record<string, unknown>).stopReason as string;
          }
        } else if (event.type === "usage") {
          accumulatedUsage = event.usage;
          // Did a thinking-off request take effect? Provider-observed; only
          // `false` marks the run (final-turn-thinking.ts).
          state = noteThinkingSuppressed(state, event.resolvedParams?.thinkingSuppressed);
        } else if (event.type === "logprobs") {
          accumulatedLogprobs = [...accumulatedLogprobs, ...event.logprobs];
        } else if (event.type === "tool_use_start") {
          // Native FC: start accumulating a new tool call
          accumulatedToolCalls.push({ id: event.id, name: event.name, input: "" });
          // A cut-off already reported wins: the call may be partial.
          if (accumulatedStopReason !== "max_tokens") accumulatedStopReason = "tool_use";
        } else if (event.type === "tool_use_delta") {
          // Native FC: accumulate JSON input for the current tool call
          const currentTC = accumulatedToolCalls[accumulatedToolCalls.length - 1];
          if (currentTC) {
            currentTC.input += event.input;
          }
        } else if (event.type === "error") {
          streamConsumeError = event.error;
          streamConsumeErrorClass = IN_BAND_STREAM_ERROR_CLASS;
        }
      }),
    ).pipe(
      // Providers (packages/llm-provider/src/providers/local.ts) implement
      // retry-on-timeout by re-forking a fresh `Stream.async` producer per
      // attempt (see `retryStreamBeforeFirstEmission`). Effect's own fiber
      // bookkeeping logs "Fiber terminated with an unhandled error" for
      // EVERY forked producer fiber that fails — including ones a *later*
      // retry attempt recovers from, and ones the `catchAll` below already
      // observes and converts into `streamConsumeError`/`terminatedBy:
      // "llm_error"`. That duplicate print reads as a crash even when the
      // run ultimately succeeds. Scoped to just this stream's pull (not a
      // global suppression), since every real failure is already surfaced
      // through the catchAll immediately below.
      Effect.withUnhandledErrorLogLevel(Option.none()),
      Effect.catchAll((streamErr) => {
        streamConsumeCause = streamErr;
        streamConsumeErrorClass = describeLlmFailure(streamErr).errorClass;
        streamConsumeError =
          streamErr && typeof streamErr === "object" && "message" in streamErr
            ? (streamErr as { message: string }).message
            : String(streamErr);
        return Effect.void;
      }),
    );

    if (streamConsumeError !== undefined) {
      const explained = explainProviderError(
        streamConsumeError,
        input.providerName,
        input.modelId,
      );
      // What the failed attempt had already streamed. It is dropped here (the
      // accumulators are local to this attempt); a retry reports it as void.
      const discarded: DiscardedStream = {
        textChars: accumulatedContent.length,
        thinkingChars: accumulatedThinking.length,
        toolCalls: accumulatedToolCalls.length,
      };
      return { _tag: "failed" as const, cause: streamConsumeCause, discarded, failedBeforeFirstEvent: eventsSeen === 0, state: transitionState(state, {
        status: "failed" as const,
        error: `LLM stream failed at iteration ${state.iteration}: ${explained}`,
        output: null,
        meta: {
          ...state.meta,
          terminatedBy: "llm_error",
          ...(streamConsumeErrorClass !== undefined ? { errorClass: streamConsumeErrorClass } : {}),
        },
      }) };
    }

    // Payload seam — the accumulated stream record for the normalize stage.
    return {
      _tag: "consumed" as const,
      state,
      accumulatedContent,
      accumulatedThinking,
      accumulatedUsage,
      accumulatedLogprobs,
      accumulatedToolCalls,
      accumulatedStopReason,
    };
  });
}
