import * as React from "react";
import {
  CONTEXT_SECTION_IDS,
  CONTEXT_SECTION_LABELS,
  DEFAULT_CONTEXT_LABELS,
  barLayout,
  contextSeriesColor,
  describePoint,
  describeTimeline,
  fillLabel,
  formatContextTokens,
  windowLineY,
  type ContextLabels,
  type ContextSectionId,
  type ContextTimeline,
  type ContextTimelinePoint,
} from "@reactive-agents/ui-core";

/** Props of {@link ContextChart}. */
export interface ContextChartProps {
  readonly timeline: ContextTimeline;
  /** The picked call's id, or null for none. */
  readonly selectedId?: number | null;
  /** A bar was picked (click, Enter or Space). */
  readonly onSelect?: (callId: number) => void;
  /** Show the legend under the axis. Default true. */
  readonly legend?: boolean;
  /** Replaces the legend; gets the section ids present. */
  readonly legendSnippet?: (present: readonly ContextSectionId[]) => React.ReactNode;
  /** Replaces the caption; gets the picked point. */
  readonly captionSnippet?: (point: ContextTimelinePoint | undefined) => React.ReactNode;
  readonly labels?: Partial<ContextLabels>;
  readonly className?: string;
}

const W = 300;
const H = 90;

/**
 * The run's context size per model call as stacked bars (one per main call, each slice a section)
 * against the model's window line. Draws a ui-core `ContextTimeline` and reports which bar was
 * picked; it keeps no selection of its own beyond what the host passes.
 *
 * Accessible without colour: the figure has a text summary (`describeTimeline`), every bar is a
 * button (Tab, Enter or Space picks it, Left and Right move between bars) named by its iteration,
 * tokens and largest section, every slice carries a `<title>`, the legend names each section, and
 * the caption under the chart says what the picked bar holds. Hooks: `data-ra-context-chart`,
 * `data-ra-bar`, `data-section`, `data-selected`. Colours: `--ra-ctx-*` (see styles.css).
 */
export function ContextChart({ timeline, selectedId = null, onSelect, legend = true, legendSnippet, captionSnippet, labels, className = "" }: ContextChartProps): React.ReactElement {
  const L = { ...DEFAULT_CONTEXT_LABELS, ...labels };
  const uid = React.useId();
  const bars = barLayout(timeline, W, H);
  const lineY = windowLineY(timeline, H);
  const picked = timeline.points.find((p) => p.callId === selectedId);
  const present = CONTEXT_SECTION_IDS.filter((id) => timeline.points.some((p) => p.attribution.sections.some((s) => s.id === id && s.tokens > 0)));
  const pointOf = (callId: number): ContextTimelinePoint | undefined => timeline.points.find((p) => p.callId === callId);

  /** Left and Right move focus between the bars. */
  const onKey = (e: React.KeyboardEvent<SVGGElement>, callId: number): void => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect?.(callId);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const group = e.currentTarget.parentElement;
    const all = group ? Array.from(group.querySelectorAll<SVGGElement>("[data-ra-bar]")) : [];
    const at = all.indexOf(e.currentTarget);
    const next = all[at + (e.key === "ArrowRight" ? 1 : -1)];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  return (
    <figure className={`ra-ctx-chart ${className}`.trim()} data-ra-context-chart="">
      <svg viewBox={`0 0 ${W} ${H + 4}`} role="group" aria-label={L.chartLabel} aria-describedby={`${uid}-summary`} preserveAspectRatio="none" className="ra-ctx-plot">
        {lineY !== undefined ? (
          <line x1="0" x2={W} y1={lineY + 0.5} y2={lineY + 0.5} stroke="var(--ra-fg-subtle)" strokeDasharray="3 3" strokeWidth="1" vectorEffect="non-scaling-stroke" data-ra-window-line="" />
        ) : null}
        {bars.map((b) => {
          const p = pointOf(b.callId);
          const sel = b.callId === selectedId;
          return (
            <g
              key={b.callId}
              role="button"
              tabIndex={0}
              className={`ra-ctx-bar${sel ? " sel" : ""}`}
              data-ra-bar=""
              data-call-id={b.callId}
              data-selected={sel}
              aria-pressed={sel}
              aria-label={`Iteration ${p?.iteration ?? 0}: ${formatContextTokens(p?.attribution.used ?? 0)} tokens${p?.attribution.top ? `, largest ${p.attribution.top.label.toLowerCase()}` : ""}`}
              onClick={() => onSelect?.(b.callId)}
              onKeyDown={(e) => onKey(e, b.callId)}
            >
              <rect x={b.x - 2} y="0" width={b.w + 4} height={H} fill="transparent" />
              {b.segments.map((s) => (
                <rect key={s.id} x={b.x} y={s.y} width={b.w} height={Math.max(0.5, s.h)} fill={contextSeriesColor(s.id)} data-section={s.id}>
                  <title>
                    {CONTEXT_SECTION_LABELS[s.id]}: {formatContextTokens(p?.attribution.sections.find((x) => x.id === s.id)?.tokens ?? 0)} tokens
                  </title>
                </rect>
              ))}
              {sel ? <rect x={b.x - 1.5} y={b.top - 1.5} width={b.w + 3} height={H - b.top + 3} fill="none" stroke="var(--ra-fg)" strokeWidth="1" vectorEffect="non-scaling-stroke" /> : null}
            </g>
          );
        })}
      </svg>
      <div className="ra-ctx-axis">
        <span>
          {L.iteration} {timeline.points[0]?.iteration ?? ""}
        </span>
        <span className="ra-ctx-win">{timeline.window !== undefined ? fillLabel(L.windowKnown, { size: formatContextTokens(timeline.window) }) : L.windowUnknown}</span>
        <span>
          {L.iteration} {timeline.points.at(-1)?.iteration ?? ""}
        </span>
      </div>
      {legend && present.length > 0 ? (
        legendSnippet ? (
          legendSnippet(present)
        ) : (
          <ul className="ra-ctx-legend" aria-label="Sections" data-ra-chart-legend="">
            {present.map((id) => (
              <li key={id} data-section={id}>
                <span className="ra-ctx-sw" style={{ background: contextSeriesColor(id) }} aria-hidden="true" />
                {CONTEXT_SECTION_LABELS[id]}
              </li>
            ))}
          </ul>
        )
      ) : null}
      <p id={`${uid}-summary`} className="ra-sr-only">
        {describeTimeline(timeline)}
      </p>
      <figcaption className="ra-ctx-cap" aria-live="polite" data-ra-chart-caption="">
        {captionSnippet ? captionSnippet(picked) : picked ? describePoint(picked) : null}
      </figcaption>
    </figure>
  );
}
