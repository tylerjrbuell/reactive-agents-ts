/**
 * Geometry and wording for the context-window charts. Pure: the components stay dumb and draw
 * what this returns. No chart dependency, no colour (a binding maps section ids to its own
 * series colours); inline SVG only.
 */
import type { ContextAttribution, ContextSection, ContextSectionId, ContextTimeline, ContextTimelinePoint } from "./context-attribution.js";

/** Token counts as short text: 950, 1.2k, 12k. */
export function formatContextTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const v = Math.round(n);
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

/** A 0..1 share as a whole percent; `<1%` for a nonzero sliver. */
export function formatShare(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return "0%";
  return share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;
}

/** One donut arc: a circle segment drawn with `stroke-dasharray` / `stroke-dashoffset`. */
export interface DonutSegment {
  readonly id: ContextSectionId;
  /** `stroke-dasharray` value: visible length, then the rest of the circumference. */
  readonly dasharray: string;
  /** `stroke-dashoffset` value: where the arc starts (clockwise from 12 o'clock when rotated -90deg). */
  readonly dashoffset: number;
}

/** Gap between arcs, in circumference units (px at the drawn radius). */
const GAP = 1.5;

/** Arcs for the sections that hold tokens, in section order. Empty when nothing is attributed. */
export function donutSegments(sections: readonly ContextSection[], radius: number): DonutSegment[] {
  const circ = 2 * Math.PI * radius;
  const held = sections.filter((s) => s.tokens > 0 && s.share > 0);
  let start = 0;
  return held.map((s): DonutSegment => {
    const len = s.share * circ;
    const drawn = held.length > 1 ? Math.max(0, len - GAP) : len;
    const seg: DonutSegment = { id: s.id, dasharray: `${drawn} ${circ - drawn}`, dashoffset: -start };
    start += len;
    return seg;
  });
}

/** One stacked bar segment, y measured from the top of the plot. */
export interface BarSegment {
  readonly id: ContextSectionId;
  readonly y: number;
  readonly h: number;
}
/** One bar of the per-iteration chart. */
export interface Bar {
  readonly callId: number;
  readonly x: number;
  readonly w: number;
  readonly segments: readonly BarSegment[];
  /** Top of the whole bar, for the label above it. */
  readonly top: number;
}

/** Bars of the timeline in a `width` x `height` plot, scaled to `timeline.scaleMax`. Never NaN. */
export function barLayout(timeline: ContextTimeline, width: number, height: number): Bar[] {
  const n = timeline.points.length;
  if (n === 0 || width <= 0 || height <= 0) return [];
  const slot = width / n;
  const w = Math.max(2, Math.min(40, slot * 0.7));
  return timeline.points.map((p, i): Bar => {
    const x = i * slot + (slot - w) / 2;
    const a = p.attribution;
    // Bars stack the attributed sections; a call with only reported tokens still shows its total height.
    let y = height;
    const segments: BarSegment[] = [];
    for (const s of a.sections) {
      if (s.tokens <= 0) continue;
      const h = (s.tokens / timeline.scaleMax) * height;
      y -= h;
      segments.push({ id: s.id, y, h });
    }
    return { callId: p.callId, x, w, segments, top: y };
  });
}

/** The y of the window line in a plot of `height`, or `undefined` without a window. */
export function windowLineY(timeline: ContextTimeline, height: number): number | undefined {
  return timeline.window === undefined ? undefined : height - (timeline.window / timeline.scaleMax) * height;
}

/** Text alternative for the donut: every non-empty slice, then what is missing. */
export function describeAttribution(a: ContextAttribution): string {
  const held = a.sections.filter((s) => s.tokens > 0);
  const missing = a.sections.filter((s) => s.source === "not-recorded").map((s) => s.label.toLowerCase());
  const head = a.total > 0 ? `${formatContextTokens(a.total)} tokens${a.estimated ? " (estimated)" : ""}` : "Nothing attributed";
  const win = a.windowShare !== undefined && a.window !== undefined ? `, ${formatShare(a.windowShare)} of a ${formatContextTokens(a.window)} window` : "";
  const parts = held.map((s) => `${s.label} ${formatContextTokens(s.tokens)} (${formatShare(s.share)})`).join("; ");
  const gap = missing.length > 0 ? ` Not recorded: ${missing.join(", ")}.` : "";
  return `${head}${win}.${parts ? ` ${parts}.` : ""}${gap}`;
}

/** One line for a picked bar: its iteration, tokens, window share and largest section. */
export function describePoint(p: ContextTimelinePoint): string {
  const a = p.attribution;
  const win = a.windowShare !== undefined ? `, ${formatShare(a.windowShare)} of the window` : "";
  const top = a.top ? `. Largest: ${a.top.label.toLowerCase()} (${formatShare(a.top.share)})` : "";
  return `Iteration ${p.iteration}: ${formatContextTokens(a.used)} tokens${win}${top}`;
}

/** Text alternative for the whole chart: how many calls, the range, the peak and the window. */
export function describeTimeline(t: ContextTimeline): string {
  const n = t.points.length;
  if (n === 0) return "No model calls.";
  const peak = t.points.reduce((a, b) => (b.attribution.used > a.attribution.used ? b : a));
  const win = t.window !== undefined ? ` against a ${formatContextTokens(t.window)} token window` : " (window size unknown)";
  return `Context size for ${n} model ${n === 1 ? "call" : "calls"}${win}. Peak ${formatContextTokens(peak.attribution.used)} tokens at iteration ${peak.iteration}.`;
}

/** The sections that hold tokens, largest first: the ranked list under a chart. Ties keep section order. */
export function rankedSections(a: ContextAttribution): ContextSection[] {
  return a.sections
    .map((s, i) => ({ s, i }))
    .filter((x) => x.s.tokens > 0)
    .sort((x, y) => y.s.tokens - x.s.tokens || x.i - y.i)
    .map((x) => x.s);
}
