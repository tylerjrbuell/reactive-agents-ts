/**
 * OBSERVABILITY-ONLY run correlation carried on `CompletionRequest.traceContext`.
 *
 * The kernel stamps it at request-build time; the observable-LLM wrapper
 * (`packages/reasoning/src/kernel/observable-llm.ts`) copies it onto the
 * `LLMExchangeEmitted` event so each exchange keys to the real run instead of
 * a global `llm-direct` placeholder, and carries the per-call context economy
 * (context economy system map §8).
 *
 * Providers MUST NOT read this field or send it to any API. Every adapter
 * (anthropic/openai/gemini/ollama/litellm/test) builds its payload from
 * explicit request fields and ignores it. It is snapshotted at request-build
 * time (not read at stream finalization), so it is immune to
 * FiberRef-inheritance streaming regressions.
 *
 * The context-economy shapes are declared once in `@reactive-agents/core`
 * and referenced here, never copied.
 */
import type {
  ContextAttribution,
  ContextWindowSize,
  ToolSchemaManifest,
} from "@reactive-agents/core";

/** Run correlation and per-call context attribution for one LLM request. */
export interface LLMTraceContext {
  /** Kernel task id; absent on calls made outside a run. */
  readonly taskId?: string;
  /** Kernel iteration the call belongs to. */
  readonly iteration?: number;
  /**
   * Unique id of this call within the run, allocated by the caller before the
   * request is sent. Becomes `LLMExchangeEmitted.callId`, the join key for
   * `llmCallId` on tool-call and signal-rendered events. When absent, the
   * exchange publisher allocates a fallback id.
   */
  readonly callId?: string;
  /** Context window the caller resolved for this call, with its source. */
  readonly contextWindow?: ContextWindowSize;
  /** Per-tool wire sizes of the shipped schemas (bodies on hash change). */
  readonly toolSchemas?: ToolSchemaManifest;
  /** Per-section sizes and items lost this iteration. Kernel think calls only. */
  readonly context?: ContextAttribution;
}
