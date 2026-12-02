<script lang="ts">
  /**
   * Pass rate of each set run, oldest to newest: one bar per run, scaled 0 to 100%. Plain inline SVG
   * from `trendBars` (`lib/eval-cases.ts`), with the same numbers behind "Show as a table" for screen
   * readers and exact values. Pass rate is not a live signal, so the bars are static ink, never the signal gradient.
   */
  import { passRateLabel, trendBars, type TrendPoint } from "$lib/eval-cases.js";

  interface Props {
    points: readonly TrendPoint[];
  }
  const { points }: Props = $props();

  const W = 600;
  const H = 80;
  const bars = $derived(trendBars(points, W, H));
  const when = (at: number): string => new Date(at).toLocaleString();
  const summary = $derived(points.length === 0 ? "No set runs yet." : `Pass rate over ${points.length} set run${points.length === 1 ? "" : "s"}; the latest is ${passRateLabel(points[points.length - 1]?.passRate ?? 0)}.`);
</script>

<div class="trend" data-testid="eval-trend">
  {#if points.length === 0}
    <p class="none">No set runs yet. Run the set to start a pass-rate history.</p>
  {:else}
    <svg viewBox="0 0 {W} {H}" role="img" aria-label={summary} preserveAspectRatio="none">
      <line x1="0" x2={W} y1={H} y2={H} stroke="var(--cortex-line-strong)" stroke-width="1" />
      <line x1="0" x2={W} y1="0" y2="0" stroke="var(--cortex-line)" stroke-width="1" stroke-dasharray="3 4" />
      {#each bars as b, i (b.batchId)}
        <rect x={b.x} y={H - b.height} width={b.width} height={b.height} rx="1.5" fill={(points[i]?.passRate ?? 0) >= 1 ? "var(--cortex-ok)" : "var(--cortex-text-3)"}>
          <title>{b.label}</title>
        </rect>
      {/each}
    </svg>
    <div class="axis" aria-hidden="true">
      <span>{points[0] ? when(points[0].at) : ""}</span>
      <span>{points.length > 1 && points[points.length - 1] ? when(points[points.length - 1]!.at) : ""}</span>
    </div>
    <p class="key">Full height is 100%. Green: every case passed.</p>
    <details class="tbl">
      <summary>Show as a table</summary>
      <table>
        <caption class="sr">Pass rate of each set run</caption>
        <thead><tr><th scope="col">Run</th><th scope="col">Passed</th><th scope="col">Failed</th><th scope="col">Undecided</th><th scope="col">Not graded</th><th scope="col">Rate</th></tr></thead>
        <tbody>
          {#each [...points].reverse() as p (p.batchId)}
            <tr><th scope="row">{when(p.at)}</th><td>{p.passed}</td><td>{p.failed}</td><td>{p.inconclusive}</td><td>{p.errored}</td><td>{passRateLabel(p.passRate)}</td></tr>
          {/each}
        </tbody>
      </table>
    </details>
  {/if}
</div>

<style>
  .trend { display: grid; gap: 6px; min-width: 0; }
  .none { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  svg { width: 100%; height: 96px; display: block; }
  /* Labels are HTML, not SVG text: the bars stretch to the width, text must not. */
  .axis { display: flex; justify-content: space-between; font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-2); }
  .key { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  /* Six columns of numbers: on a phone the table scrolls inside its disclosure rather than past the page edge (a block table scrolls reliably; a `details` box does not). */
  .tbl { min-width: 0; }
  .tbl table { display: block; max-width: 100%; overflow-x: auto; }
  .tbl summary { cursor: pointer; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .tbl summary:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  table { width: 100%; margin-top: 6px; border-collapse: collapse; font-size: var(--cortex-t-xs); font-variant-numeric: tabular-nums; }
  th, td { padding: 4px 8px; text-align: left; border-bottom: 1px solid var(--cortex-line); font-weight: 400; color: var(--cortex-text-2); }
  th[scope="row"] { color: var(--cortex-text); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
