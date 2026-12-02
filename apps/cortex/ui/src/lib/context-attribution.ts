// apps/cortex/ui/src/lib/context-attribution.ts
/**
 * The seam between Cortex's trace shape (`CallInspection`) and the framework's context-window
 * view models (`@reactive-agents/ui-core`: attribution, timeline, findings, pressure). The maths,
 * the thresholds and the wording live in ui-core; this file only maps one call to the plain
 * `ContextCall` input and forwards. Nothing here computes a number.
 */
import {
  attributeContext as attributeCall,
  contextFindings as findingsOf,
  contextTimeline as timelineOf,
  recordedWindowOf as recordedWindowOfCalls,
  type ContextAttribution,
  type ContextCall,
  type ContextFinding,
  type ContextTimeline,
  type ContextWindowReading,
  type RecordedSection,
} from "@reactive-agents/ui-core";
import type { CallInspection } from "./llm-call-inspection.js";
import { apportionRecorded } from "./recorded-call-data.js";

export {
  CONTEXT_SECTION_LABELS,
  contextWindowOf,
  estimateContextTokens as estimateTokens,
  type AttributionSource,
  type ContextAttribution,
  type ContextFinding,
  type ContextSection,
  type ContextSectionId,
  type ContextTimeline,
  type ContextTimelinePoint,
  type FindingSeverity,
  type RecordedSection,
} from "@reactive-agents/ui-core";

/** Returns exact section counts for a call, or `undefined` when none were recorded for it (a host override). */
export type RecordedContextSource = (call: CallInspection) => readonly RecordedSection[] | undefined;

/**
 * The framework's own per-call record as section counts: section kinds mapped to slices
 * (`SECTION_KIND_TO_SLICE`), the shipped tool schemas as `tools`, all scaled to the provider's
 * `tokensIn` (`apportionRecorded`). `undefined` for calls without recorded sections (older traces).
 */
export const recordedFromCall: RecordedContextSource = (call) => {
  const slices = apportionRecorded(call.recorded, call.usage.tokensIn);
  if (!slices) return undefined;
  const rows: RecordedSection[] = slices.map((s) => ({ id: s.slice, tokens: s.tokens, source: s.source }));
  const has = (id: RecordedSection["id"]): boolean => rows.some((r) => r.id === id);
  // Slices this call genuinely did not carry are a recorded zero, not "not recorded".
  for (const id of ["system", "guidance", "skills", "memory", "history", "toolResults"] as const) if (!has(id)) rows.push({ id, tokens: 0, source: "recorded" });
  if (!has("tools") && call.recorded?.toolSchemas) rows.push({ id: "tools", tokens: 0, source: "recorded" });
  rows.push({ id: "modelTurns", tokens: 0, source: "recorded", note: "Model replies are counted in conversation history." });
  return rows;
};

const cache = new WeakMap<CallInspection, ContextCall>();

/** One traced call as the plain input the ui-core view models read. */
export function toContextCall(call: CallInspection, recorded?: RecordedContextSource): ContextCall {
  const hit = recorded ? undefined : cache.get(call);
  if (hit) return hit;
  const mapped: ContextCall = {
    id: call.id,
    position: call.position,
    iteration: call.iteration,
    lane: call.lane,
    systemPrompt: call.systemPrompt,
    systemPromptTruncated: call.systemPromptTruncated,
    toolSchemaNames: call.toolSchemaNames,
    messages: call.messages,
    guidanceChars: call.signals.filter((s) => s.rendered).map((s) => s.contentLen),
    tokensIn: call.usage.tokensIn,
    cacheReadTokensIn: call.usage.cacheReadTokensIn,
    toolRuns: call.toolRuns,
    recordedSections: recorded?.(call) ?? recordedFromCall(call),
    recordedWindow: call.recorded?.window,
  };
  if (!recorded) cache.set(call, mapped);
  return mapped;
}

const mapAll = (calls: readonly CallInspection[], recorded?: RecordedContextSource): ContextCall[] => calls.map((c) => toContextCall(c, recorded));

/** Share of the window per section for one call. */
export function attributeContext(call: CallInspection, window?: number, recorded?: RecordedContextSource): ContextAttribution {
  return attributeCall(toContextCall(call, recorded), window);
}

/** One point per main call, for the per-iteration chart. */
export function contextTimeline(calls: readonly CallInspection[], window?: number, recorded?: RecordedContextSource): ContextTimeline {
  return timelineOf(mapAll(calls, recorded), window);
}

/** Pressure, bloat and clipping findings for a run, loudest first. */
export function contextFindings(calls: readonly CallInspection[], window?: number, recorded?: RecordedContextSource): ContextFinding[] {
  return findingsOf(mapAll(calls, recorded), window);
}

/** The latest main call's recorded window, which beats the one inferred from `ContextPressure`. */
export function recordedWindowOf(calls: readonly CallInspection[]): ContextWindowReading | undefined {
  return recordedWindowOfCalls(mapAll(calls));
}
