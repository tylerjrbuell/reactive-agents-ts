// apps/cortex/ui/src/lib/call-inspections-memo.ts
import { buildCallInspections, tracedEventsOf, type CallInspection } from "./llm-call-inspection.js";
import type { TimelineGroup } from "./stores/timeline-store.js";

/** A run's call inspections, or why they could not be read. */
export interface BuiltInspections {
  readonly calls: readonly CallInspection[];
  readonly error: string;
}

// The timeline store hands out a new array per run update and the same array to every reader,
// so keying on it computes once per update however many surfaces (drawer, context panel) ask.
const cache = new WeakMap<readonly TimelineGroup[], BuiltInspections>();

/** `buildCallInspections` over a timeline, memoised by the timeline object; never throws. */
export function inspectionsOf(timeline: readonly TimelineGroup[]): BuiltInspections {
  const hit = cache.get(timeline);
  if (hit) return hit;
  let built: BuiltInspections;
  try {
    built = { calls: buildCallInspections(tracedEventsOf(timeline)), error: "" };
  } catch (e) {
    built = { calls: [], error: e instanceof Error ? e.message : String(e) };
  }
  cache.set(timeline, built);
  return built;
}
