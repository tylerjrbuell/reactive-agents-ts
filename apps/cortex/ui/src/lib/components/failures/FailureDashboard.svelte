<script lang="ts">
  /**
   * The failure dashboard body. Dumb: it draws the `FailureView` it is given and the
   * links for the `FailureQuery` it is on; the page owns fetching and the URL. Order
   * follows the question a person asks: how bad is it, who is at fault, why, which
   * model / provider / strategy, which tool, when, and the runs behind it.
   */
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import BucketBars from "./BucketBars.svelte";
  import FailureRunList from "./FailureRunList.svelte";
  import ToolFailureTable from "./ToolFailureTable.svelte";
  import TrendChart from "./TrendChart.svelte";
  import VerdictBar from "./VerdictBar.svelte";
  import { FILTER_KEYS, failuresHref, percent, sampleLine, verdictLabel, withoutFilter, type FailureQuery, type FailureView } from "$lib/failures.js";

  interface Props {
    view: FailureView;
    query: FailureQuery;
  }
  const { view, query }: Props = $props();

  const t = $derived(view.report.totals);
  const filters = $derived(FILTER_KEYS.flatMap((k) => (query.filter[k] !== undefined ? [{ key: k, value: query.filter[k] as string }] : [])));
  const filtered = $derived(filters.length > 0);
  const noRuns = $derived(t.runs === 0);
  const clean = $derived(t.runs > 0 && t.problems === 0 && view.report.tools.length === 0);
  const chipLabel = (key: string, value: string): string => (key === "verdict" ? `verdict: ${verdictLabel(value)}` : `${key}: ${value}`);
</script>

<div class="fd" data-testid="failure-dashboard">
  <p class="sample" class:warn={view.sample.partial} role="status" data-testid="failure-sample">{sampleLine(view)}</p>

  {#if filtered}
    <div class="chips" aria-label="Active filters">
      {#each filters as f (f.key)}
        <a class="chip" href={failuresHref(withoutFilter(query, f.key))} data-sveltekit-noscroll aria-label="Remove filter {chipLabel(f.key, f.value)}">
          <span>{chipLabel(f.key, f.value)}</span><span aria-hidden="true">×</span>
        </a>
      {/each}
      <a class="clear" href={failuresHref({ window: query.window, filter: {} })} data-sveltekit-noscroll>Clear all</a>
    </div>
  {/if}

  {#if noRuns}
    <EmptyState
      icon="filter"
      title={filtered ? "No runs match these filters" : "No runs to analyse"}
      description={filtered ? "Remove a filter, or widen the window." : "Runs that wrote a trace in this window appear here. Tracing is on for every run started from Cortex."}
    />
  {:else}
    <dl class="tiles" data-testid="failure-tiles">
      <div class="tile"><dt>Runs analysed</dt><dd>{t.runs}</dd></div>
      <div class="tile bad"><dt>Failed</dt><dd>{t.failed}</dd></div>
      <div class="tile warn"><dt>Succeeded, doubted</dt><dd>{t.flagged}</dd></div>
      <div class="tile"><dt>Stopped by you</dt><dd>{t.interrupted}</dd></div>
      <div class="tile"><dt>Problem rate</dt><dd>{percent(t.rate)}</dd></div>
    </dl>

    {#if clean}
      <EmptyState icon="check" title="Nothing failed in this window" description="Every analysed run ended cleanly and no tool call failed." />
    {/if}

    <div class="grid">
      <Panel title="Who is at fault">
        <VerdictBar split={view.report.verdicts} {query} />
        <p class="foot">Over failed and doubted runs, by the framework's attribution. Harness means your setup likely caused it; model means the model's output did.</p>
      </Panel>
      <Panel title="Why runs failed">
        <BucketBars
          title="Causes"
          filterKey="cause"
          {query}
          rows={view.report.causes.map((c) => ({ key: c.cause, label: c.cause, note: c.headline, problems: c.count, verdicts: c.verdicts }))}
        />
      </Panel>
    </div>

    <div class="grid three">
      {#each view.report.dimensions as d (d.id)}
        {#if d.id === "model" || d.id === "provider" || d.id === "strategy"}
          <Panel title="By {d.label.toLowerCase()}">
            <BucketBars
              title={d.label}
              filterKey={d.id}
              more={d.more}
              {query}
              rows={d.buckets.map((b) => ({
                key: b.key,
                label: b.key,
                note: b.topCause?.headline,
                problems: b.problems,
                runs: b.runs,
                rate: b.rate,
                verdicts: b.verdicts,
              }))}
            />
          </Panel>
        {/if}
      {/each}
    </div>

    <Panel title="Over time"><TrendChart points={view.report.trend} /></Panel>
    <Panel title="Tools"><ToolFailureTable tools={view.report.tools} {query} /></Panel>
    <Panel title="Runs"><FailureRunList runs={view.runs} matched={view.matched} /></Panel>
  {/if}
</div>

<style>
  .fd { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; }
  .sample { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .sample.warn { color: var(--cortex-text); font-weight: 600; }
  .chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .chip { display: inline-flex; align-items: center; gap: 8px; padding: 3px 10px; border-radius: 999px; background: var(--cortex-surface-2); box-shadow: inset 0 0 0 1px var(--cortex-line-strong); font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); text-decoration: none; }
  .chip:hover { background: var(--cortex-surface-3); }
  .chip:focus-visible, .clear:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .clear { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .tiles { margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
  .tile { padding: 10px 14px; border-radius: 10px; background: var(--cortex-surface-1); box-shadow: inset 0 0 0 1px var(--cortex-line); }
  .tile dt { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .tile dd { margin: 2px 0 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xl); font-weight: 600; color: var(--cortex-text); }
  .tile.bad { box-shadow: inset 3px 0 0 var(--cortex-bad), inset 0 0 0 1px var(--cortex-line); }
  .tile.warn { box-shadow: inset 3px 0 0 var(--cortex-warn), inset 0 0 0 1px var(--cortex-line); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .grid.three { grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr)); }
  .foot { margin: 10px 0 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  @media (max-width: 900px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
