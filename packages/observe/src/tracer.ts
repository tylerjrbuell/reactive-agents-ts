import { Effect, Layer, Schema } from "effect";
import * as otelApi from "@opentelemetry/api";
import { EventBus, type AgentEvent } from "@reactive-agents/core";
import { redactSecrets, defaultRedactors } from "@reactive-agents/observability";
import {
  GEN_AI_SEMCONV_SCHEMA_URL,
  projectAgentStartedGenAiAttrs,
  projectLLMCompletedGenAiAttrs,
  projectLLMExchangeGenAiAttrs,
  projectLLMStartedGenAiAttrs,
  projectToolStartedGenAiAttrs,
} from "./gen-ai-semconv.js";

// ─── OpenInference semantic attribute keys ───

const OI = {
  SPAN_KIND: "openinference.span.kind",
  INPUT_VALUE: "input.value",
  OUTPUT_VALUE: "output.value",
  LLM_MODEL_NAME: "llm.model_name",
  LLM_PROVIDER: "llm.provider",
  LLM_TOKEN_COUNT_PROMPT: "llm.token_count.prompt",
  LLM_TOKEN_COUNT_COMPLETION: "llm.token_count.completion",
  LLM_TOKEN_COUNT_TOTAL: "llm.token_count.total",
  TOOL_NAME: "tool.name",
  TOOL_PARAMETERS: "tool.parameters",
  TOOL_OUTPUT: "tool.output",
} as const;

// ─── Span kinds ───

const SpanKind = {
  AGENT: "AGENT",
  LLM: "LLM",
  TOOL: "TOOL",
} as const;

// ─── Tracer Convention Options ───

/**
 * Schema configuring which semantic attribute conventions the tracer emits.
 *
 * Both conventions default to `true` so spans work out of the box with
 * OpenInference backends (Arize Phoenix, Langfuse) and general-purpose
 * OpenTelemetry GenAI backends (Datadog, Grafana, Honeycomb, Elastic,
 * New Relic, OTel Collector GenAI processors). Disable either flag to reduce
 * attribute duplication when targeting a single backend family.
 */
export const TracerConventionOptionsSchema = Schema.Struct({
  /** Emit OpenInference semantic attributes (`openinference.span.kind`, `llm.*`, `tool.*`). Defaults to `true`. */
  openInference: Schema.optional(Schema.Boolean),
  /** Emit OpenTelemetry GenAI semantic convention attributes (`gen_ai.*`, pinned to `GEN_AI_SEMCONV_VERSION`). Defaults to `true`. */
  genAi: Schema.optional(Schema.Boolean),
});

/** Configuration for semantic attribute convention emission. */
export type TracerConventionOptions = typeof TracerConventionOptionsSchema.Type;

// ─── State ───

/** Active OpenTelemetry spans indexed by task, LLM request, and tool call IDs. */
export interface SpanMap {
  /** taskId → root workflow span */
  workflows: Map<string, otelApi.Span>;
  /** requestId → LLM child span */
  llmCalls: Map<string, otelApi.Span>;
  /** callId → tool child span */
  toolCalls: Map<string, otelApi.Span>;
}

/**
 * Create an empty {@link SpanMap} for tracking in-flight agent, LLM, and tool spans.
 *
 * @returns Fresh span map instance
 */
export function createSpanMap(): SpanMap {
  return {
    workflows: new Map(),
    llmCalls: new Map(),
    toolCalls: new Map(),
  };
}

/**
 * Pure event dispatch — the switch statement that drives OTel spans off the
 * EventBus's AgentEvent stream. Extracted so it can be driven directly in
 * tests (no EventBus/Effect runtime required) and shared with the live
 * subscription in {@link createOpenInferenceTracerLayer}, guaranteeing test
 * and production run the identical code path.
 *
 * @param tracer - OpenTelemetry tracer instance
 * @param spans - Mutable map of currently open spans
 * @param event - Incoming `AgentEvent` from the EventBus
 * @param options - Optional semantic convention toggles (both default to `true`)
 */
export function handleTracerEvent(
  tracer: otelApi.Tracer,
  spans: SpanMap,
  event: AgentEvent,
  options?: TracerConventionOptions,
): void {
  const emitOpenInference = options?.openInference ?? true;
  const emitGenAi = options?.genAi ?? true;

  switch (event._tag) {
    case "AgentStarted": {
      const attributes: otelApi.Attributes = {
        "agent.id": event.agentId,
        "task.id": event.taskId,
        ...(emitOpenInference
          ? {
              [OI.SPAN_KIND]: SpanKind.AGENT,
              [OI.LLM_MODEL_NAME]: event.model,
              [OI.LLM_PROVIDER]: event.provider,
            }
          : {}),
        ...(emitGenAi ? projectAgentStartedGenAiAttrs(event) : {}),
      };
      const span = tracer.startSpan(`agent:${event.agentId}`, {
        kind: otelApi.SpanKind.INTERNAL,
        attributes,
        startTime: event.timestamp,
      });
      spans.workflows.set(event.taskId, span);
      break;
    }

    case "AgentCompleted": {
      const span = spans.workflows.get(event.taskId);
      if (!span) break;
      span.setAttributes({
        "agent.iterations": event.totalIterations,
        "agent.success": event.success,
        ...(emitOpenInference
          ? { [OI.LLM_TOKEN_COUNT_TOTAL]: event.totalTokens }
          : {}),
      });
      if (event.error) {
        span.setStatus({
          code: otelApi.SpanStatusCode.ERROR,
          message: event.error,
        });
        span.recordException(new Error(event.error));
      } else {
        span.setStatus({ code: otelApi.SpanStatusCode.OK });
      }
      span.end();
      spans.workflows.delete(event.taskId);
      break;
    }

    case "LLMRequestStarted": {
      const parentSpan = spans.workflows.get(event.taskId);
      const ctx = parentSpan
        ? otelApi.trace.setSpan(otelApi.ROOT_CONTEXT, parentSpan)
        : otelApi.ROOT_CONTEXT;
      const attributes: otelApi.Attributes = {
        "task.id": event.taskId,
        "request.id": event.requestId,
        ...(emitOpenInference
          ? {
              [OI.SPAN_KIND]: SpanKind.LLM,
              [OI.LLM_MODEL_NAME]: event.model,
              [OI.LLM_PROVIDER]: event.provider,
              // contextSize is optional (2026-08-27): the pre-call
              // chokepoint has no honest measurement for it, so it may be
              // absent — never fabricate an attribute value for it here.
              ...(typeof event.contextSize === "number"
                ? { [OI.LLM_TOKEN_COUNT_PROMPT]: event.contextSize }
                : {}),
            }
          : {}),
        ...(emitGenAi ? projectLLMStartedGenAiAttrs(event) : {}),
      };
      const span = tracer.startSpan(
        `llm:${event.provider}/${event.model}`,
        {
          kind: otelApi.SpanKind.CLIENT,
          attributes,
        },
        ctx,
      );
      spans.llmCalls.set(event.requestId, span);
      break;
    }

    case "LLMExchangeEmitted": {
      if (!emitGenAi) break;
      const requestId = `${event.taskId}:${event.iteration}:${event.requestKind}`;
      const span = spans.llmCalls.get(requestId);
      if (!span) break;
      const attrs = projectLLMExchangeGenAiAttrs(event);
      if (Object.keys(attrs).length > 0) {
        span.setAttributes(attrs);
      }
      break;
    }

    case "LLMRequestCompleted": {
      const span = spans.llmCalls.get(event.requestId);
      if (!span) break;
      const tokensIn = event.tokensIn ?? Math.round(event.tokensUsed * 0.7);
      const tokensOut = event.tokensOut ?? Math.round(event.tokensUsed * 0.3);
      span.setAttributes({
        "llm.duration_ms": event.durationMs,
        ...(emitOpenInference
          ? {
              [OI.LLM_TOKEN_COUNT_PROMPT]: tokensIn,
              [OI.LLM_TOKEN_COUNT_COMPLETION]: tokensOut,
              [OI.LLM_TOKEN_COUNT_TOTAL]: event.tokensUsed,
            }
          : {}),
        ...(emitGenAi
          ? projectLLMCompletedGenAiAttrs(event, tokensIn, tokensOut)
          : {}),
      });
      // Absent cost = unknown price: omit the attribute rather than emit 0.
      if (event.estimatedCost !== undefined) {
        span.setAttribute("llm.estimated_cost_usd", event.estimatedCost);
      }
      if (event.priceSource !== undefined) {
        span.setAttribute("llm.price_source", event.priceSource);
      }
      if (event.cached) {
        span.setAttribute("llm.cached", true);
      }
      span.setStatus({ code: otelApi.SpanStatusCode.OK });
      span.end();
      spans.llmCalls.delete(event.requestId);
      break;
    }

    case "ToolCallStarted": {
      const parentSpan = spans.workflows.get(event.taskId);
      const ctx = parentSpan
        ? otelApi.trace.setSpan(otelApi.ROOT_CONTEXT, parentSpan)
        : otelApi.ROOT_CONTEXT;
      const attributes: otelApi.Attributes = {
        "task.id": event.taskId,
        "tool.call_id": event.callId,
        ...(emitOpenInference
          ? {
              [OI.SPAN_KIND]: SpanKind.TOOL,
              [OI.TOOL_NAME]: event.toolName,
            }
          : {}),
        ...(emitGenAi ? projectToolStartedGenAiAttrs(event) : {}),
      };
      const span = tracer.startSpan(
        `tool:${event.toolName}`,
        {
          kind: otelApi.SpanKind.INTERNAL,
          attributes,
          startTime: event.timestamp ?? Date.now(),
        },
        ctx,
      );
      if (event.iteration !== undefined) {
        span.setAttribute("agent.iteration", event.iteration);
      }
      spans.toolCalls.set(event.callId, span);
      break;
    }

    case "ToolCallCompleted": {
      const span = spans.toolCalls.get(event.callId);
      if (!span) break;
      span.setAttributes({
        "tool.duration_ms": event.durationMs,
        "tool.success": event.success,
      });
      // F8: redact secrets before tool args/results are exported to OTLP.
      if (emitOpenInference && event.args !== undefined) {
        span.setAttribute(
          OI.TOOL_PARAMETERS,
          redactSecrets(JSON.stringify(event.args), defaultRedactors),
        );
      }
      if (emitOpenInference && event.result !== undefined) {
        span.setAttribute(
          OI.TOOL_OUTPUT,
          redactSecrets(JSON.stringify(event.result), defaultRedactors),
        );
      }
      if (!event.success && event.error) {
        span.setStatus({
          code: otelApi.SpanStatusCode.ERROR,
          message: event.error,
        });
        span.recordException(new Error(event.error));
      } else {
        span.setStatus({ code: otelApi.SpanStatusCode.OK });
      }
      span.end();
      spans.toolCalls.delete(event.callId);
      break;
    }

    default:
      break;
  }
}

// ─── Layer ───

/**
 * Create an Effect `Layer` that subscribes to the `EventBus` and emits
 * OpenTelemetry spans for agent, LLM, and tool lifecycles.
 *
 * By default, emits both OpenInference attributes and OpenTelemetry GenAI
 * semantic convention attributes (`gen_ai.*`, pinned to
 * `GEN_AI_SEMCONV_VERSION`). Pass `{ genAi: false }` or
 * `{ openInference: false }` to opt out of either convention.
 *
 * @param options - Optional semantic convention emission toggles
 * @returns Scoped Effect Layer requiring `EventBus`
 */
export function createOpenInferenceTracerLayer(
  options?: TracerConventionOptions,
): Layer.Layer<never, never, EventBus> {
  const emitGenAi = options?.genAi ?? true;

  return Layer.scopedDiscard(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      const tracer = otelApi.trace.getTracerProvider().getTracer(
        "reactive-agents",
        "0.11.0",
        emitGenAi ? { schemaUrl: GEN_AI_SEMCONV_SCHEMA_URL } : undefined,
      );
      const spans = createSpanMap();

      const unsub = yield* bus.subscribe((event) =>
        Effect.sync(() => handleTracerEvent(tracer, spans, event, options)),
      );

      // Clean up subscription when layer is released
      return yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsub();
          // End any leaked spans
          for (const span of spans.workflows.values()) span.end();
          for (const span of spans.llmCalls.values()) span.end();
          for (const span of spans.toolCalls.values()) span.end();
          spans.workflows.clear();
          spans.llmCalls.clear();
          spans.toolCalls.clear();
        }),
      );
    }),
  );
}

/**
 * Default tracer layer emitting both OpenInference and OpenTelemetry GenAI
 * (`gen_ai.*`, pinned to `GEN_AI_SEMCONV_VERSION`) semantic attributes.
 *
 * Use {@link createOpenInferenceTracerLayer} to disable either convention.
 */
export const OpenInferenceTracerLayer: Layer.Layer<never, never, EventBus> =
  createOpenInferenceTracerLayer();
