<script lang="ts">
  /**
   * One call's context window as a donut, a legend of every section and a table fallback. Draws
   * the ui-core `ContextAttribution` it is given and owns only which slice is highlighted:
   * hovering or focusing a legend row lights its arc. The same numbers are in the table (for
   * screen readers and anyone who would rather read than compare arcs) and in the donut's text
   * alternative, so colour is never the only channel. A badge says whether the numbers are
   * recorded, partly estimated or estimated, and a not-recorded slice says so instead of showing 0.
   *
   * `ranked` orders the legend largest first (empty rows stay last); the default is the stable
   * section order. Slots: `header` (above the donut; gets the attribution). Hooks:
   * `data-ra-context-attribution`, `data-section`, `data-source`. Colours: `--ra-ctx-*`.
   */
  import type { Snippet } from "svelte";
  import {
    describeAttribution,
    donutSegments,
    formatContextTokens,
    formatShare,
    rankedSections,
    // Aliased: the component is itself named ContextAttribution, and the generated declaration would clash.
    type ContextAttribution as Attribution,
    type ContextSectionId,
  } from "@reactive-agents/ui-core";
  import { tooltip, type TooltipOptions } from "./tooltip.js";
  import { contextSeriesColor } from "./context-series.js";
  import { DEFAULT_CONTEXT_LABELS, type ContextLabels } from "./context-labels.js";

  interface Props {
    attribution: Attribution;
    ranked?: boolean;
    header?: Snippet<[Attribution]>;
    /** The host's on/off switch for the explanatory tooltips (a user setting, say). Default on. */
    tooltipEnabled?: boolean | (() => boolean);
    labels?: Partial<ContextLabels>;
    class?: string;
  }
  const { attribution: a, ranked = false, header, tooltipEnabled, labels, class: className = "" }: Props = $props();
  const tip = (text: string): TooltipOptions => ({ text, ...(tooltipEnabled !== undefined ? { enabled: tooltipEnabled } : {}) });

  const L = $derived({ ...DEFAULT_CONTEXT_LABELS, ...labels });
  const R = 40;
  const segments = $derived(donutSegments(a.sections, R));
  const rows = $derived(ranked ? [...rankedSections(a), ...a.sections.filter((s) => s.tokens <= 0)] : a.sections);
  let active = $state<ContextSectionId | null>(null);
  const shown = $derived(active ? a.sections.find((s) => s.id === active) : undefined);
  const WINDOW_SOURCE = {
    provider: "Window as sent to the provider",
    capability: "Window from the model's capability row",
    declared: "Window you declared on the model",
    inferred: "Window inferred from context pressure",
  } as const;
</script>

<div class="ra-ctx-attr {className}" data-ra-context-attribution data-basis={a.basis}>
  {#if header}{@render header(a)}{/if}
  <div class="top">
    {#if a.basis === "recorded"}<span class="badge" data-tone="ok" data-ra-basis use:tooltip={tip(L.recordedWhy)}>{L.recorded}</span>
    {:else if a.basis === "mixed"}<span class="badge" data-tone="warn" data-ra-basis use:tooltip={tip(L.mixedWhy)}>{L.partlyEstimated}</span>
    {:else}<span class="badge" data-tone="warn" data-ra-basis use:tooltip={tip(L.estimatedWhy)}>{L.estimated}</span>{/if}
    {#if a.reportedIn !== undefined && a.usedSource === "recorded"}
      <span class="note">Provider reported {a.reportedIn.toLocaleString()} input tokens</span>
    {/if}
    {#if a.cachedIn !== undefined}
      <span class="note" data-ra-cached>{a.cachedIn.toLocaleString()} cached{a.reportedIn ? ` (${formatShare(a.cachedIn / a.reportedIn)})` : ""}</span>
    {/if}
    {#if a.window !== undefined && a.windowSource}
      <span class="note" data-ra-window-source>{WINDOW_SOURCE[a.windowSource]}</span>
    {/if}
  </div>

  {#if a.total === 0}
    <p class="note" data-ra-empty>{L.nothingAttributed}</p>
  {:else}
    <div class="body">
      <svg class="donut" viewBox="0 0 100 100" role="img" aria-label={describeAttribution(a)}>
        <circle cx="50" cy="50" r={R} fill="none" stroke="var(--ra-border)" stroke-width="12" />
        {#each segments as seg (seg.id)}
          <circle
            cx="50" cy="50" r={R} fill="none" stroke={contextSeriesColor(seg.id)} stroke-width={active === seg.id ? 15 : 12}
            stroke-dasharray={seg.dasharray} stroke-dashoffset={seg.dashoffset} transform="rotate(-90 50 50)"
            opacity={active && active !== seg.id ? 0.35 : 1} data-section={seg.id}
          />
        {/each}
        <text x="50" y="49" text-anchor="middle" class="big">{formatContextTokens(shown ? shown.tokens : a.total)}</text>
        <text x="50" y="61" text-anchor="middle" class="small">
          {shown ? `${formatShare(shown.share)} of call` : a.windowShare !== undefined ? `${formatShare(a.windowShare)} of window` : "tokens"}
        </text>
      </svg>

      <ul class="legend">
        {#each rows as s (s.id)}
          <li data-section={s.id} data-source={s.source}>
            <button
              type="button" class="row" class:dim={s.tokens === 0}
              onmouseenter={() => (active = s.tokens > 0 ? s.id : null)} onmouseleave={() => (active = null)}
              onfocus={() => (active = s.tokens > 0 ? s.id : null)} onblur={() => (active = null)}
              aria-label="{s.label}: {s.source === 'not-recorded' ? L.notRecorded : `${formatContextTokens(s.tokens)} tokens, ${formatShare(s.share)}`}"
            >
              <span class="sw" style:background={s.tokens > 0 ? contextSeriesColor(s.id) : "transparent"} class:ghost={s.tokens === 0}></span>
              <span class="lab">{s.label}</span>
              {#if s.source === "not-recorded"}
                <span class="val nr" use:tooltip={tip(s.note ?? L.notRecordedWhy)}>{L.notRecorded}</span>
              {:else}
                <span class="val">{s.clipped ? "≥ " : a.basis === "mixed" && s.source === "estimated" ? "~" : ""}{formatContextTokens(s.tokens)} <span class="pc">{formatShare(s.share)}</span></span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    </div>

    <details class="tbl">
      <summary>{L.showTable}</summary>
      <table>
        <caption class="sr">{L.tableCaption}</caption>
        <thead><tr><th scope="col">Section</th><th scope="col">Tokens</th><th scope="col">Share</th><th scope="col">Source</th></tr></thead>
        <tbody>
          {#each rows as s (s.id)}
            <tr><th scope="row">{s.label}</th><td>{s.clipped ? "≥ " : ""}{s.tokens.toLocaleString()}</td><td>{formatShare(s.share)}</td><td>{s.source === "not-recorded" ? L.notRecorded : s.source}</td></tr>
          {/each}
        </tbody>
      </table>
    </details>
  {/if}
</div>

<style>
  .ra-ctx-attr { display: grid; gap: 10px; min-width: 0; container-type: inline-size; }
  .top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .badge { display: inline-flex; align-items: center; padding: 1px 8px; border: 1px solid currentColor; border-radius: 999px; font-size: var(--ra-text-xs); font-weight: 500; line-height: 1.5; }
  .badge[data-tone="ok"] { color: var(--ra-ok); }
  .badge[data-tone="warn"] { color: var(--ra-warn); }
  .note { margin: 0; font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); }
  .body { display: grid; grid-template-columns: 132px minmax(0, 1fr); gap: 14px; align-items: center; }
  @container (max-width: 300px) { .body { grid-template-columns: minmax(0, 1fr); } }
  /* Not `.ring`: Tailwind's `ring` utility (a 3px blue box-shadow) would frame the SVG in a host that uses it. */
  .donut { width: 132px; height: 132px; }
  .donut circle { transition: opacity var(--ra-duration) ease-out; }
  .big { font-family: var(--ra-font-mono); font-size: 15px; fill: var(--ra-fg); }
  /* SVG user units: the 100-unit viewBox renders at 132px, so 8.5 is 11.2px (nothing under 11px). */
  .small { font-size: 8.5px; fill: var(--ra-fg-muted); }
  .legend { margin: 0; padding: 0; list-style: none; display: grid; gap: 1px; min-width: 0; }
  .row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 6px; border: 0; border-radius: 6px; background: none; font: inherit; font-size: var(--ra-text-xs); color: var(--ra-fg); text-align: left; cursor: default; }
  .row:hover, .row:focus-visible { background: var(--ra-surface-raised); }
  .row:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .row.dim .lab { color: var(--ra-fg-subtle); }
  .sw { flex: none; width: 10px; height: 10px; border-radius: 3px; }
  .sw.ghost { border: 1px dashed var(--ra-fg-subtle); }
  .lab { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .val { font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); color: var(--ra-fg); }
  .val.nr { font-family: var(--ra-font); color: var(--ra-fg-subtle); }
  .pc { color: var(--ra-fg-subtle); }
  .tbl summary { cursor: pointer; font-size: var(--ra-text-xs); color: var(--ra-fg-muted); }
  .tbl summary:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; border-radius: 4px; }
  table { width: 100%; margin-top: 6px; border-collapse: collapse; font-size: var(--ra-text-xs); }
  th, td { padding: 3px 6px; text-align: left; border-bottom: 1px solid var(--ra-border); }
  td { font-family: var(--ra-font-mono); }
  thead th { color: var(--ra-fg-muted); font-weight: 600; }
  tbody th { font-weight: 400; color: var(--ra-fg); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  @media (prefers-reduced-motion: reduce) { .donut circle { transition: none; } }
</style>
