<script lang="ts">
  /**
   * How full the context window is: a percentage and a flat meter, tinted at the two upper
   * levels (the words `high` and `critical` are never colour alone: the percentage is text).
   * Give it `events` (the framework's `ContextPressure` events; it falls back to iteration
   * progress when there are none) or a ready `pressure` reading from ui-core
   * `contextPressureOf`. Draws nothing it was not given.
   */
  import { contextPressureOf, pressureTone, type ContextEventLike, type ContextPressureReading } from "@reactive-agents/ui-core";
  import { DEFAULT_CONTEXT_LABELS, fillLabel, type ContextLabels } from "@reactive-agents/ui-core";

  interface Props {
    /** Framework events to read the pressure from. */
    events?: readonly ContextEventLike[];
    /** A ready reading; wins over `events`. `null` shows the empty text. */
    pressure?: ContextPressureReading | null;
    labels?: Partial<ContextLabels>;
    class?: string;
  }
  const { events = [], pressure: given, labels, class: className = "" }: Props = $props();

  const L = $derived({ ...DEFAULT_CONTEXT_LABELS, ...labels });
  const reading = $derived(given !== undefined ? given : contextPressureOf(events));
  const pct = $derived(Math.max(0, Math.min(100, reading?.utilizationPct ?? 0)));
  const tone = $derived(reading ? pressureTone(reading.level) : "neutral");
  const title = $derived(reading?.isFallback ? L.gaugeProgress : L.gaugeWindow);
  const fill = fillLabel;
</script>

<section class="ra-gauge {className}" data-ra-context-gauge data-tone={tone}>
  {#if !reading}
    <h3>{L.gaugeWindow}</h3>
    <p class="hint" data-ra-gauge-empty>{L.gaugeEmpty}</p>
  {:else}
    <div class="row"><h3>{title}</h3><span class="v" data-tone={tone}>{pct.toFixed(0)}%</span></div>
    <div class="meter" role="meter" aria-label="{title} used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} data-tone={tone}>
      <i style:width="{pct}%"></i>
    </div>
    <div class="row meta">
      {#if reading.isFallback && reading.tokensUsed === 0 && (reading.maxIterations ?? 0) > 0}
        <span>{fill(L.gaugeIterationOf, { i: reading.iteration ?? 0, max: reading.maxIterations ?? 0 })}</span>
      {:else}
        <span>{fill(L.gaugeTokens, { n: reading.tokensUsed.toLocaleString() })}</span>
      {/if}
      {#if reading.tokensAvailable != null}
        <span>{fill(L.gaugeAvailable, { n: reading.tokensAvailable.toLocaleString() })}</span>
      {:else if reading.isFallback}
        <span>{L.gaugeFallbackNote}</span>
      {/if}
    </div>
  {/if}
</section>

<style>
  .ra-gauge { display: grid; gap: 8px; min-width: 0; }
  h3 { margin: 0; font-size: var(--ra-text-xs); font-weight: 600; color: var(--ra-fg-muted); }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .v { font-family: var(--ra-font-mono); font-size: var(--ra-text-sm); color: var(--ra-fg); }
  .v[data-tone="warn"] { color: var(--ra-warn); }
  .v[data-tone="bad"] { color: var(--ra-bad); }
  .meter { position: relative; height: 4px; border-radius: 4px; background: var(--ra-border); overflow: hidden; }
  .meter > i { position: absolute; inset: 0 auto 0 0; border-radius: inherit; background: var(--ra-fg-muted); transition: width calc(var(--ra-duration) * 2) ease-out; }
  .meter[data-tone="warn"] > i { background: var(--ra-warn); }
  .meter[data-tone="bad"] > i { background: var(--ra-bad); }
  .meta { font-family: var(--ra-font-mono); font-size: var(--ra-text-2xs, 11px); color: var(--ra-fg-subtle); }
  .hint { margin: 0; font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
  @media (prefers-reduced-motion: reduce) { .meter > i { transition: none; } }
</style>
