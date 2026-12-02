import * as React from "react";
import { DEFAULT_CONTEXT_LABELS, contextPressureOf, fillLabel, pressureTone, type ContextEventLike, type ContextLabels, type ContextPressureReading } from "@reactive-agents/ui-core";

/** Props of {@link ContextGauge}. */
export interface ContextGaugeProps {
  /** Framework events to read the pressure from. */
  readonly events?: readonly ContextEventLike[];
  /** A ready reading; wins over `events`. `null` shows the empty text. */
  readonly pressure?: ContextPressureReading | null;
  readonly labels?: Partial<ContextLabels>;
  readonly className?: string;
}

/**
 * How full the context window is: a percentage and a flat meter, tinted at the two upper levels
 * (the words `high` and `critical` are never colour alone: the percentage is text). Give it
 * `events` (the framework's `ContextPressure` events; it falls back to iteration progress when
 * there are none) or a ready `pressure` reading from ui-core `contextPressureOf`. Draws nothing it
 * was not given. Hooks: `data-ra-context-gauge`, `data-tone`, `data-ra-gauge-empty`.
 */
export function ContextGauge({ events = [], pressure: given, labels, className = "" }: ContextGaugeProps): React.ReactElement {
  const L = { ...DEFAULT_CONTEXT_LABELS, ...labels };
  const reading = given !== undefined ? given : contextPressureOf(events);
  const pct = Math.max(0, Math.min(100, reading?.utilizationPct ?? 0));
  const tone = reading ? pressureTone(reading.level) : "neutral";
  const title = reading?.isFallback ? L.gaugeProgress : L.gaugeWindow;
  return (
    <section className={`ra-gauge ${className}`.trim()} data-ra-context-gauge="" data-tone={tone}>
      {!reading ? (
        <>
          <h3>{L.gaugeWindow}</h3>
          <p className="ra-gauge-hint" data-ra-gauge-empty="">
            {L.gaugeEmpty}
          </p>
        </>
      ) : (
        <>
          <div className="ra-gauge-row">
            <h3>{title}</h3>
            <span className="ra-gauge-v" data-tone={tone}>
              {pct.toFixed(0)}%
            </span>
          </div>
          <div className="ra-gauge-meter" role="meter" aria-label={`${title} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} data-tone={tone}>
            <i style={{ width: `${pct}%` }} />
          </div>
          <div className="ra-gauge-row ra-gauge-meta">
            {reading.isFallback && reading.tokensUsed === 0 && (reading.maxIterations ?? 0) > 0 ? (
              <span>{fillLabel(L.gaugeIterationOf, { i: reading.iteration ?? 0, max: reading.maxIterations ?? 0 })}</span>
            ) : (
              <span>{fillLabel(L.gaugeTokens, { n: reading.tokensUsed.toLocaleString() })}</span>
            )}
            {reading.tokensAvailable != null ? <span>{fillLabel(L.gaugeAvailable, { n: reading.tokensAvailable.toLocaleString() })}</span> : reading.isFallback ? <span>{L.gaugeFallbackNote}</span> : null}
          </div>
        </>
      )}
    </section>
  );
}
