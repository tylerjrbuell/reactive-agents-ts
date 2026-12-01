// apps/cortex/ui/src/lib/virtual-window.ts
/**
 * Windowing math for long lists: given each item's height, the scroll position and
 * the viewport, which items to mount and how much empty space stands in for the rest.
 * Pure and dependency-free; `VirtualList.svelte` is the one thin wrapper over it.
 * Heights may be estimates until the item is measured; the caller rebuilds offsets
 * when a measurement changes.
 */

/** Lists shorter than this render whole: windowing buys nothing and costs measurement. */
export const WINDOW_THRESHOLD = 120;

/** True when a list of `count` items should be windowed. */
export const shouldWindow = (count: number): boolean => count >= WINDOW_THRESHOLD;

/** Prefix sums of the item heights: `offsets[i]` is the top of item `i`, `offsets[count]` the total height. */
export function buildOffsets(count: number, heightOf: (index: number) => number): Float64Array {
  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i += 1) offsets[i + 1] = (offsets[i] ?? 0) + Math.max(0, heightOf(i));
  return offsets;
}

/** The items to mount (`start` inclusive, `end` exclusive) and the space above and below them. */
export interface VirtualRange {
  readonly start: number;
  readonly end: number;
  readonly padTop: number;
  readonly padBottom: number;
  readonly total: number;
}

/** Index of the item that contains `y` (the last item whose top is at or above `y`). */
function indexAt(offsets: Float64Array, count: number, y: number): number {
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((offsets[mid] ?? 0) <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The visible range plus `overscan` items each side.
 * @param scrollTop how far the top of the list is above the top of the viewport (negative = list starts below it)
 * @param viewport the visible height in px
 */
export function computeWindow(offsets: Float64Array, scrollTop: number, viewport: number, overscan: number): VirtualRange {
  const count = offsets.length - 1;
  const total = offsets[count] ?? 0;
  if (count <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0, total: 0 };
  const top = Math.max(0, scrollTop);
  const first = indexAt(offsets, count, Math.min(top, Math.max(0, total - 1)));
  const last = indexAt(offsets, count, Math.min(top + Math.max(1, viewport) - 1, Math.max(0, total - 1)));
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, last + 1 + overscan);
  return { start, end, padTop: offsets[start] ?? 0, padBottom: total - (offsets[end] ?? total), total };
}
