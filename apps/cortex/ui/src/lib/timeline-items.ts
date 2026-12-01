// apps/cortex/ui/src/lib/timeline-items.ts
import type { TimelineGroup } from "./stores/timeline-store.js";
import type { TimelineRow } from "./stores/timeline-filter.js";

/** One line of the Timeline list: a loop header or an event row. `key` is stable across updates. */
export type TimelineItem =
  | { readonly kind: "head"; readonly key: string; readonly iteration: number }
  | { readonly kind: "row"; readonly key: string; readonly row: TimelineRow };

/** Flatten loop groups into the single list the windowed Timeline renders. */
export function flattenTimeline(groups: readonly TimelineGroup[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  for (const g of groups) {
    out.push({ kind: "head", key: `loop-${g.iteration}`, iteration: g.iteration });
    for (const row of g.rows) out.push({ kind: "row", key: row.id, row });
  }
  return out;
}
