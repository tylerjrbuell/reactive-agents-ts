import * as React from "react";
import {
  DEFAULT_CONTEXT_LABELS,
  contextSeriesColor,
  describeAttribution,
  donutSegments,
  formatContextTokens,
  formatShare,
  rankedSections,
  type ContextAttribution as Attribution,
  type ContextLabels,
  type ContextSectionId,
  type TooltipOptions,
} from "@reactive-agents/ui-core";
import { useTooltip } from "./Tooltip.js";

/** Props of {@link ContextAttribution}. */
export interface ContextAttributionProps {
  readonly attribution: Attribution;
  /** Order the legend largest first (empty rows stay last); the default is the stable section order. */
  readonly ranked?: boolean;
  /** Rendered above the donut; gets the attribution. */
  readonly header?: (attribution: Attribution) => React.ReactNode;
  /** The host's on/off switch for the explanatory tooltips (a user setting, say). Default on. */
  readonly tooltipEnabled?: boolean | (() => boolean);
  readonly labels?: Partial<ContextLabels>;
  readonly className?: string;
}

const R = 40;
const WINDOW_SOURCE = {
  provider: "Window as sent to the provider",
  capability: "Window from the model's capability row",
  declared: "Window you declared on the model",
  inferred: "Window inferred from context pressure",
} as const;

interface TippedProps extends React.HTMLAttributes<HTMLSpanElement> {
  readonly tip: TooltipOptions;
}

/** A span that carries the shared tooltip (one hook per element, so each tipped element is a component). */
function Tipped({ tip, ...rest }: TippedProps): React.ReactElement {
  const ref = useTooltip<HTMLSpanElement>(tip);
  return <span ref={ref} {...rest} />;
}

/**
 * One call's context window as a donut, a legend of every section and a table fallback. Draws the
 * ui-core `ContextAttribution` it is given and owns only which slice is highlighted: hovering or
 * focusing a legend row lights its arc. The same numbers are in the table (for screen readers and
 * anyone who would rather read than compare arcs) and in the donut's text alternative, so colour
 * is never the only channel. A badge says whether the numbers are recorded, partly estimated or
 * estimated, and a not-recorded slice says so instead of showing 0.
 *
 * Hooks: `data-ra-context-attribution`, `data-section`, `data-source`. Colours: `--ra-ctx-*`.
 */
export function ContextAttribution({ attribution: a, ranked = false, header, tooltipEnabled, labels, className = "" }: ContextAttributionProps): React.ReactElement {
  const L = { ...DEFAULT_CONTEXT_LABELS, ...labels };
  const tip = (text: string): TooltipOptions => ({ text, ...(tooltipEnabled !== undefined ? { enabled: tooltipEnabled } : {}) });
  const segments = donutSegments(a.sections, R);
  const rows = ranked ? [...rankedSections(a), ...a.sections.filter((s) => s.tokens <= 0)] : a.sections;
  const [active, setActive] = React.useState<ContextSectionId | null>(null);
  const shown = active ? a.sections.find((s) => s.id === active) : undefined;
  const basisBadge =
    a.basis === "recorded" ? (
      <Tipped className="ra-ctx-badge" data-tone="ok" data-ra-basis="" tip={tip(L.recordedWhy)}>
        {L.recorded}
      </Tipped>
    ) : a.basis === "mixed" ? (
      <Tipped className="ra-ctx-badge" data-tone="warn" data-ra-basis="" tip={tip(L.mixedWhy)}>
        {L.partlyEstimated}
      </Tipped>
    ) : (
      <Tipped className="ra-ctx-badge" data-tone="warn" data-ra-basis="" tip={tip(L.estimatedWhy)}>
        {L.estimated}
      </Tipped>
    );

  return (
    <div className={`ra-ctx-attr ${className}`.trim()} data-ra-context-attribution="" data-basis={a.basis}>
      {header ? header(a) : null}
      <div className="ra-ctx-top">
        {basisBadge}
        {a.reportedIn !== undefined && a.usedSource === "recorded" ? <span className="ra-ctx-note">Provider reported {a.reportedIn.toLocaleString()} input tokens</span> : null}
        {a.cachedIn !== undefined ? (
          <span className="ra-ctx-note" data-ra-cached="">
            {a.cachedIn.toLocaleString()} cached{a.reportedIn ? ` (${formatShare(a.cachedIn / a.reportedIn)})` : ""}
          </span>
        ) : null}
        {a.window !== undefined && a.windowSource ? (
          <span className="ra-ctx-note" data-ra-window-source="">
            {WINDOW_SOURCE[a.windowSource]}
          </span>
        ) : null}
      </div>

      {a.total === 0 ? (
        <p className="ra-ctx-note" data-ra-empty="">
          {L.nothingAttributed}
        </p>
      ) : (
        <>
          <div className="ra-ctx-body">
            <svg className="ra-ctx-donut" viewBox="0 0 100 100" role="img" aria-label={describeAttribution(a)}>
              <circle cx="50" cy="50" r={R} fill="none" stroke="var(--ra-border)" strokeWidth="12" />
              {segments.map((seg) => (
                <circle
                  key={seg.id}
                  cx="50"
                  cy="50"
                  r={R}
                  fill="none"
                  stroke={contextSeriesColor(seg.id)}
                  strokeWidth={active === seg.id ? 15 : 12}
                  strokeDasharray={seg.dasharray}
                  strokeDashoffset={seg.dashoffset}
                  transform="rotate(-90 50 50)"
                  opacity={active && active !== seg.id ? 0.35 : 1}
                  data-section={seg.id}
                />
              ))}
              <text x="50" y="49" textAnchor="middle" className="ra-ctx-big">
                {formatContextTokens(shown ? shown.tokens : a.total)}
              </text>
              <text x="50" y="61" textAnchor="middle" className="ra-ctx-small">
                {shown ? `${formatShare(shown.share)} of call` : a.windowShare !== undefined ? `${formatShare(a.windowShare)} of window` : "tokens"}
              </text>
            </svg>

            <ul className="ra-ctx-legend-list">
              {rows.map((s) => (
                <li key={s.id} data-section={s.id} data-source={s.source}>
                  <button
                    type="button"
                    className={`ra-ctx-row${s.tokens === 0 ? " dim" : ""}`}
                    onMouseEnter={() => setActive(s.tokens > 0 ? s.id : null)}
                    onMouseLeave={() => setActive(null)}
                    onFocus={() => setActive(s.tokens > 0 ? s.id : null)}
                    onBlur={() => setActive(null)}
                    aria-label={`${s.label}: ${s.source === "not-recorded" ? L.notRecorded : `${formatContextTokens(s.tokens)} tokens, ${formatShare(s.share)}`}`}
                  >
                    <span className={`ra-ctx-sw${s.tokens === 0 ? " ghost" : ""}`} style={{ background: s.tokens > 0 ? contextSeriesColor(s.id) : "transparent" }} />
                    <span className="ra-ctx-lab">{s.label}</span>
                    {s.source === "not-recorded" ? (
                      <Tipped className="ra-ctx-val nr" tip={tip(s.note ?? L.notRecordedWhy)}>
                        {L.notRecorded}
                      </Tipped>
                    ) : (
                      <span className="ra-ctx-val">
                        {s.clipped ? "≥ " : a.basis === "mixed" && s.source === "estimated" ? "~" : ""}
                        {formatContextTokens(s.tokens)} <span className="ra-ctx-pc">{formatShare(s.share)}</span>
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </div>

          <details className="ra-ctx-tbl">
            <summary>{L.showTable}</summary>
            <table>
              <caption className="ra-sr-only">{L.tableCaption}</caption>
              <thead>
                <tr>
                  <th scope="col">Section</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Share</th>
                  <th scope="col">Source</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.id}>
                    <th scope="row">{s.label}</th>
                    <td>
                      {s.clipped ? "≥ " : ""}
                      {s.tokens.toLocaleString()}
                    </td>
                    <td>{formatShare(s.share)}</td>
                    <td>{s.source === "not-recorded" ? L.notRecorded : s.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
    </div>
  );
}
