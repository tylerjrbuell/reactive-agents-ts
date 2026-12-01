<script lang="ts">
  /**
   * Runs per day with the failed or doubted share drawn over each column. Dumb:
   * inline SVG from `trendBars`, no chart library. A table of the same numbers sits
   * behind "Show as a table" for screen readers and for reading exact values.
   */
  import { describeTrend, trendBars, type FailureView } from "$lib/failures.js";

  interface Props {
    points: FailureView["report"]["trend"];
  }
  const { points }: Props = $props();

  const W = 600;
  const H = 90;
  const bars = $derived(trendBars(points, W, H));
</script>

<div class="tc" data-testid="failure-trend">
  {#if points.length === 0}
    <p class="none">No dated runs to chart.</p>
  {:else}
    <svg viewBox="0 0 {W} {H + 18}" role="img" aria-label={describeTrend(points)} preserveAspectRatio="none">
      <line x1="0" x2={W} y1={H} y2={H} stroke="var(--cortex-line-strong)" stroke-width="1" />
      {#each bars as b (b.day)}
        <rect x={b.x} y={H - b.runsHeight} width={b.width} height={b.runsHeight} rx="1.5" fill="var(--cortex-surface-3)" />
        <rect x={b.x} y={H - b.problemsHeight} width={b.width} height={b.problemsHeight} rx="1.5" fill="var(--cortex-bad)" />
      {/each}
      <text x="0" y={H + 14} class="ax">{points[0]?.day}</text>
      <text x={W} y={H + 14} text-anchor="end" class="ax">{points[points.length - 1]?.day}</text>
    </svg>
    <p class="key"><span class="sw all"></span>runs <span class="sw bad"></span>failed or doubted</p>
    <details class="tbl">
      <summary>Show as a table</summary>
      <table>
        <caption class="sr">Runs and problem runs per day</caption>
        <thead><tr><th scope="col">Day</th><th scope="col">Runs</th><th scope="col">Failed or doubted</th><th scope="col">Harness</th><th scope="col">Model</th><th scope="col">Environment</th></tr></thead>
        <tbody>
          {#each points as p (p.day)}
            <tr><th scope="row">{p.day}</th><td>{p.runs}</td><td>{p.problems}</td><td>{p.harness}</td><td>{p.model}</td><td>{p.environment}</td></tr>
          {/each}
        </tbody>
      </table>
    </details>
  {/if}
</div>

<style>
  .tc { display: grid; gap: 6px; min-width: 0; }
  .none { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  svg { width: 100%; height: 120px; display: block; }
  .ax { font-family: var(--cortex-font-data); font-size: 11px; fill: var(--cortex-text-2); }
  .key { margin: 0; display: flex; align-items: center; gap: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .sw { width: 10px; height: 10px; border-radius: 3px; margin-left: 8px; }
  .sw:first-child { margin-left: 0; }
  .sw.all { background: var(--cortex-surface-3); box-shadow: inset 0 0 0 1px var(--cortex-line-strong); }
  .sw.bad { background: var(--cortex-bad); }
  .tbl summary { cursor: pointer; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .tbl summary:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  table { width: 100%; margin-top: 6px; border-collapse: collapse; font-size: var(--cortex-t-xs); }
  th, td { padding: 3px 6px; text-align: left; border-bottom: 1px solid var(--cortex-line); }
  td { font-family: var(--cortex-font-data); }
  thead th { color: var(--cortex-text-2); font-weight: 600; }
  tbody th { font-weight: 400; font-family: var(--cortex-font-data); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
