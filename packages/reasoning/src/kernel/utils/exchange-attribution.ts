/**
 * The context-attribution fields of one `LLMExchangeEmitted` (context economy
 * system map §8): the request's `callId`, its resolved window, the tool-schema
 * manifest and the kernel's section record. Declared once on
 * `LLMTraceContext` (llm-provider) and picked here, never copied.
 */
import { ulid } from "ulid";
import type { LLMTraceContext } from "@reactive-agents/llm-provider";

/** A fresh, run-unique LLM call id (`LLMExchangeEmitted.callId`). */
export const newLlmCallId = (): string => ulid();

/** The `traceContext` fields an exchange carries verbatim. */
export type ExchangeAttribution = Pick<LLMTraceContext, "callId" | "contextWindow" | "toolSchemas" | "context" | "toolIndex" | "toolSurfaceChange">;

/**
 * The present attribution fields of `src`, for spreading onto the published
 * exchange. Absent stays absent, so an exchange without them is byte-identical
 * to one recorded before they existed.
 */
export function exchangeAttribution(src: ExchangeAttribution): ExchangeAttribution {
  return {
    ...(src.callId !== undefined ? { callId: src.callId } : {}),
    ...(src.contextWindow !== undefined ? { contextWindow: src.contextWindow } : {}),
    ...(src.toolSchemas !== undefined ? { toolSchemas: src.toolSchemas } : {}),
    ...(src.context !== undefined ? { context: src.context } : {}),
    ...(src.toolIndex !== undefined ? { toolIndex: src.toolIndex } : {}),
    ...(src.toolSurfaceChange !== undefined ? { toolSurfaceChange: src.toolSurfaceChange } : {}),
  };
}
