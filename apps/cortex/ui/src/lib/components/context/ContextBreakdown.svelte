<script lang="ts">
  /**
   * One call's context window as a donut with a legend and a table fallback. Dumb: it
   * draws the `ContextAttribution` it is given (`lib/context-attribution.ts`) and owns
   * only which slice is highlighted. Hovering or focusing a legend row highlights its
   * arc; the same numbers are in the table for screen readers and for anyone who would
   * rather read than compare arcs. Used by the Context tab and the inspector's section.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import type { ContextAttribution, ContextSectionId } from "$lib/context-attribution.js";
  import { SECTION_COLOR, describeAttribution, donutSegments, formatShare, formatTokens } from "$lib/context-chart.js";

  interface Props {
    attribution: ContextAttribution;
  }
  const { attribution: a }: Props = $props();

  const R = 40;
  const segments = $derived(donutSegments(a.sections, R));
  let active = $state<ContextSectionId | null>(null);
  const shown = $derived(active ? a.sections.find((s) => s.id === active) : undefined);
  const SOURCE_WHY = "This trace has no per-section sizes, so these numbers are estimated from the recorded text at about 4 characters per token.";
  const RECORDED_WHY = "Section sizes were recorded for this call and scaled so the slices add up to the input tokens the provider reported. Providers report one input count per call, never one per section.";
  const MIXED_WHY = "Some slices rest on recorded sizes and some only on a characters-per-token estimate. Slices marked ~ are estimated.";
  const WINDOW_SOURCE = {
    provider: "Window as sent to the provider",
    capability: "Window from the model's capability row",
    declared: "Window you declared on the model",
    inferred: "Window inferred from context pressure",
  } as const;
</script>

<div class="bd" data-testid="context-breakdown">
  <div class="top">
    {#if a.basis === "recorded"}<span use:tooltip={RECORDED_WHY}><Badge tone="ok">recorded</Badge></span>
    {:else if a.basis === "mixed"}<span use:tooltip={MIXED_WHY}><Badge tone="warn">partly estimated</Badge></span>
    {:else}<span use:tooltip={SOURCE_WHY}><Badge tone="warn">estimated</Badge></span>{/if}
    {#if a.reportedIn !== undefined && a.usedSource === "recorded"}
      <span class="note">Provider reported {a.reportedIn.toLocaleString()} input tokens</span>
    {/if}
    {#if a.cachedIn !== undefined}
      <span class="note" data-testid="context-cached">{a.cachedIn.toLocaleString()} cached{a.reportedIn ? ` (${formatShare(a.cachedIn / a.reportedIn)})` : ""}</span>
    {/if}
    {#if a.window !== undefined && a.windowSource}
      <span class="note" data-testid="context-window-source">{WINDOW_SOURCE[a.windowSource]}</span>
    {/if}
  </div>

  {#if a.total === 0}
    <p class="note" data-testid="context-empty">No text was recorded for this call, so nothing can be attributed.</p>
  {:else}
    <div class="body">
      <svg class="donut" viewBox="0 0 100 100" role="img" aria-label={describeAttribution(a)}>
        <circle cx="50" cy="50" r={R} fill="none" stroke="var(--cortex-surface-3)" stroke-width="12" />
        {#each segments as seg (seg.id)}
          <circle
            cx="50" cy="50" r={R} fill="none" stroke={SECTION_COLOR[seg.id]} stroke-width={active === seg.id ? 15 : 12}
            stroke-dasharray={seg.dasharray} stroke-dashoffset={seg.dashoffset} transform="rotate(-90 50 50)"
            opacity={active && active !== seg.id ? 0.35 : 1}
          />
        {/each}
        <text x="50" y="49" text-anchor="middle" class="big">{formatTokens(shown ? shown.tokens : a.total)}</text>
        <text x="50" y="61" text-anchor="middle" class="small">
          {shown ? `${formatShare(shown.share)} of call` : a.windowShare !== undefined ? `${formatShare(a.windowShare)} of window` : "tokens"}
        </text>
      </svg>

      <ul class="legend">
        {#each a.sections as s (s.id)}
          <li>
            <button
              type="button" class="row" class:dim={s.tokens === 0}
              onmouseenter={() => (active = s.tokens > 0 ? s.id : null)} onmouseleave={() => (active = null)}
              onfocus={() => (active = s.tokens > 0 ? s.id : null)} onblur={() => (active = null)}
              aria-label="{s.label}: {s.source === 'not-recorded' ? 'not recorded' : `${formatTokens(s.tokens)} tokens, ${formatShare(s.share)}`}"
            >
              <span class="sw" style:background={s.tokens > 0 ? SECTION_COLOR[s.id] : "transparent"} class:ghost={s.tokens === 0}></span>
              <span class="lab">{s.label}</span>
              {#if s.source === "not-recorded"}
                <span class="val nr" use:tooltip={s.note ?? "Not recorded in this trace."}>not recorded</span>
              {:else}
                <span class="val">{s.clipped ? "≥ " : a.basis === "mixed" && s.source === "estimated" ? "~" : ""}{formatTokens(s.tokens)} <span class="pc">{formatShare(s.share)}</span></span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    </div>

    <details class="tbl">
      <summary>Show as a table</summary>
      <table>
        <caption class="sr">Context window by section</caption>
        <thead><tr><th scope="col">Section</th><th scope="col">Tokens</th><th scope="col">Share</th><th scope="col">Source</th></tr></thead>
        <tbody>
          {#each a.sections as s (s.id)}
            <tr><th scope="row">{s.label}</th><td>{s.clipped ? "≥ " : ""}{s.tokens.toLocaleString()}</td><td>{formatShare(s.share)}</td><td>{s.source === "not-recorded" ? "not recorded" : s.source}</td></tr>
          {/each}
        </tbody>
      </table>
    </details>
  {/if}
</div>

<style>
  .bd { display: grid; gap: 10px; min-width: 0; }
  .top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .note { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .body { display: grid; grid-template-columns: 132px minmax(0, 1fr); gap: 14px; align-items: center; }
  @container (max-width: 300px) { .body { grid-template-columns: minmax(0, 1fr); } }
  /* Not `.ring`: Tailwind's `ring` utility (a 3px blue box-shadow) would frame the SVG. */
  .donut { width: 132px; height: 132px; }
  .donut circle { transition: opacity var(--cortex-d-fast) var(--cortex-ease-out); }
  .big { font-family: var(--cortex-font-data); font-size: 15px; fill: var(--cortex-text); }
  /* SVG user units: the 100-unit viewBox renders at 132px, so 8.5 is 11.2px (nothing under 11px). */
  .small { font-size: 8.5px; fill: var(--cortex-text-2); }
  .legend { margin: 0; padding: 0; list-style: none; display: grid; gap: 1px; min-width: 0; }
  .row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 6px; border: 0; border-radius: 6px; background: none; font: inherit; font-size: var(--cortex-t-xs); color: var(--cortex-text); text-align: left; cursor: default; }
  .row:hover, .row:focus-visible { background: var(--cortex-surface-2); }
  .row:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .row.dim .lab { color: var(--cortex-text-3); }
  .sw { flex: none; width: 10px; height: 10px; border-radius: 3px; }
  .sw.ghost { border: 1px dashed var(--cortex-text-3); }
  .lab { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .val { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); }
  .val.nr { font-family: var(--cortex-font-ui); color: var(--cortex-text-3); }
  .pc { color: var(--cortex-text-3); }
  .tbl summary { cursor: pointer; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .tbl summary:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  table { width: 100%; margin-top: 6px; border-collapse: collapse; font-size: var(--cortex-t-xs); }
  th, td { padding: 3px 6px; text-align: left; border-bottom: 1px solid var(--cortex-line); }
  td { font-family: var(--cortex-font-data); }
  thead th { color: var(--cortex-text-2); font-weight: 600; }
  tbody th { font-weight: 400; color: var(--cortex-text); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  @media (prefers-reduced-motion: reduce) { .donut circle { transition: none; } }
</style>
