<script lang="ts">
  /**
   * The run's context size per model call as stacked bars (one per main call, each slice a
   * section) against the model's window line. Draws a ui-core `ContextTimeline` and reports
   * which bar was picked; it keeps no selection of its own beyond what the host passes.
   *
   * Accessible without colour: the figure has a text summary (`describeTimeline`), every bar is a
   * button (Tab, Enter or Space picks it, Left and Right move between bars) named by its
   * iteration, tokens and largest section, every slice carries a `<title>`, the legend names each
   * section, and the caption under the chart says what the picked bar holds.
   *
   * Slots: `legend` (replace the legend; gets the section ids present), `caption` (replace the
   * caption; gets the picked point). Hooks: `data-ra-context-chart`, `data-ra-bar`,
   * `data-section`, `data-selected`. Colours: `--ra-ctx-*` (see styles.css).
   */
  import type { Snippet } from "svelte";
  import {
    CONTEXT_SECTION_IDS,
    CONTEXT_SECTION_LABELS,
    barLayout,
    describePoint,
    describeTimeline,
    formatContextTokens,
    windowLineY,
    type ContextSectionId,
    type ContextTimeline,
    type ContextTimelinePoint,
  } from "@reactive-agents/ui-core";
  import { contextSeriesColor } from "./context-series.js";
  import { DEFAULT_CONTEXT_LABELS, fillLabel, type ContextLabels } from "./context-labels.js";

  interface Props {
    timeline: ContextTimeline;
    /** The picked call's id, or null for none. */
    selectedId?: number | null;
    onselect?: (callId: number) => void;
    /** Show the legend under the axis. Default true. */
    legend?: boolean;
    legendSnippet?: Snippet<[readonly ContextSectionId[]]>;
    captionSnippet?: Snippet<[ContextTimelinePoint | undefined]>;
    labels?: Partial<ContextLabels>;
    class?: string;
  }
  const { timeline, selectedId = null, onselect, legend = true, legendSnippet, captionSnippet, labels, class: className = "" }: Props = $props();

  const L = $derived({ ...DEFAULT_CONTEXT_LABELS, ...labels });
  const uid = $props.id();
  const W = 300;
  const H = 90;
  const bars = $derived(barLayout(timeline, W, H));
  const lineY = $derived(windowLineY(timeline, H));
  const picked = $derived(timeline.points.find((p) => p.callId === selectedId));
  const present = $derived(CONTEXT_SECTION_IDS.filter((id) => timeline.points.some((p) => p.attribution.sections.some((s) => s.id === id && s.tokens > 0))));
  const pointOf = (callId: number): ContextTimelinePoint | undefined => timeline.points.find((p) => p.callId === callId);

  /** Left and Right move focus between the bars. */
  function onKey(e: KeyboardEvent, callId: number): void {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onselect?.(callId);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const group = (e.currentTarget as Element).parentElement;
    const all = group ? Array.from(group.querySelectorAll<SVGGElement>("[data-ra-bar]")) : [];
    const at = all.indexOf(e.currentTarget as SVGGElement);
    const next = all[at + (e.key === "ArrowRight" ? 1 : -1)];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  }
</script>

<figure class="ra-ctx-chart {className}" data-ra-context-chart>
  <svg viewBox="0 0 {W} {H + 4}" role="group" aria-label={L.chartLabel} aria-describedby="{uid}-summary" preserveAspectRatio="none" class="plot">
    {#if lineY !== undefined}
      <line x1="0" x2={W} y1={lineY + 0.5} y2={lineY + 0.5} stroke="var(--ra-fg-subtle)" stroke-dasharray="3 3" stroke-width="1" vector-effect="non-scaling-stroke" data-ra-window-line />
    {/if}
    {#each bars as b (b.callId)}
      {@const p = pointOf(b.callId)}
      {@const sel = b.callId === selectedId}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <g
        role="button" tabindex="0" class="bar" class:sel data-ra-bar data-call-id={b.callId} data-selected={sel}
        aria-pressed={sel}
        aria-label="Iteration {p?.iteration ?? 0}: {formatContextTokens(p?.attribution.used ?? 0)} tokens{p?.attribution.top ? `, largest ${p.attribution.top.label.toLowerCase()}` : ''}"
        onclick={() => onselect?.(b.callId)}
        onkeydown={(e) => onKey(e, b.callId)}
      >
        <rect x={b.x - 2} y="0" width={b.w + 4} height={H} fill="transparent" />
        {#each b.segments as s (s.id)}
          <rect x={b.x} y={s.y} width={b.w} height={Math.max(0.5, s.h)} fill={contextSeriesColor(s.id)} data-section={s.id}>
            <title>{CONTEXT_SECTION_LABELS[s.id]}: {formatContextTokens(p?.attribution.sections.find((x) => x.id === s.id)?.tokens ?? 0)} tokens</title>
          </rect>
        {/each}
        {#if sel}
          <rect x={b.x - 1.5} y={b.top - 1.5} width={b.w + 3} height={H - b.top + 3} fill="none" stroke="var(--ra-fg)" stroke-width="1" vector-effect="non-scaling-stroke" />
        {/if}
      </g>
    {/each}
  </svg>
  <div class="axis">
    <span>{L.iteration} {timeline.points[0]?.iteration ?? ""}</span>
    <span class="win">{timeline.window !== undefined ? fillLabel(L.windowKnown, { size: formatContextTokens(timeline.window) }) : L.windowUnknown}</span>
    <span>{L.iteration} {timeline.points.at(-1)?.iteration ?? ""}</span>
  </div>
  {#if legend && present.length > 0}
    {#if legendSnippet}
      {@render legendSnippet(present)}
    {:else}
      <ul class="legend" aria-label="Sections" data-ra-chart-legend>
        {#each present as id (id)}
          <li data-section={id}><span class="sw" style:background={contextSeriesColor(id)} aria-hidden="true"></span>{CONTEXT_SECTION_LABELS[id]}</li>
        {/each}
      </ul>
    {/if}
  {/if}
  <p id="{uid}-summary" class="sr">{describeTimeline(timeline)}</p>
  <figcaption class="cap" aria-live="polite" data-ra-chart-caption>
    {#if captionSnippet}{@render captionSnippet(picked)}{:else if picked}{describePoint(picked)}{/if}
  </figcaption>
</figure>

<style>
  .ra-ctx-chart { margin: 0; display: grid; gap: 4px; min-width: 0; }
  .plot { width: 100%; height: 96px; display: block; overflow: visible; }
  .bar { cursor: pointer; outline: none; }
  .bar:focus-visible rect:first-child { stroke: var(--ra-focus); stroke-width: 2; }
  .bar:hover rect:not(:first-child) { opacity: 0.85; }
  .axis { display: flex; justify-content: space-between; gap: 8px; font-family: var(--ra-font-mono); font-size: var(--ra-text-2xs, 11px); color: var(--ra-fg-subtle); }
  .win { font-family: var(--ra-font); text-align: center; }
  .legend { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: var(--ra-text-xs); color: var(--ra-fg-muted); }
  .legend li { display: inline-flex; align-items: center; gap: 5px; }
  .sw { flex: none; width: 9px; height: 9px; border-radius: 2px; }
  .cap { min-height: 1.4em; font-size: var(--ra-text-xs); color: var(--ra-fg-muted); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); margin: 0; }
</style>
