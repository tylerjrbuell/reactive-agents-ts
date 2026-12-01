<script lang="ts">
  /**
   * Who is at fault, over the problem runs: one stacked bar (harness, model,
   * environment, unattributed) with a legend. Dumb. Each segment and legend row is a
   * link that filters the dashboard to that verdict (clicking the active one clears
   * it). The legend repeats every count in text, so colour is never the only channel.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import { VERDICTS, failuresHref, percent, stackSegments, withFilter, type FailureQuery, type VerdictSplit } from "$lib/failures.js";

  interface Props {
    split: VerdictSplit;
    query: FailureQuery;
  }
  const { split, query }: Props = $props();

  const segments = $derived(stackSegments(split));
  const total = $derived(VERDICTS.reduce((n, v) => n + split[v.id], 0));
  const hrefOf = (id: string): string => failuresHref(withFilter(query, "verdict", id));
  const active = (id: string): boolean => query.filter.verdict === id;
</script>

<div class="vb" data-testid="verdict-bar">
  {#if total === 0}
    <p class="none">No failed or doubted runs to attribute.</p>
  {:else}
    <div class="bar" role="img" aria-label={segments.map((s) => `${s.label} ${s.count}`).join(", ")}>
      {#each segments as s (s.id)}
        <a class="seg seg-{s.id}" style:flex-grow={s.count} href={hrefOf(s.id)} aria-label="{s.label}: {s.count} runs. Filter to these runs." data-sveltekit-noscroll></a>
      {/each}
    </div>
    <ul class="legend">
      {#each VERDICTS as v (v.id)}
        <li>
          <a class="row" class:on={active(v.id)} class:zero={split[v.id] === 0} href={hrefOf(v.id)} aria-current={active(v.id) ? "true" : undefined} data-sveltekit-noscroll use:tooltip={v.hint}>
            <span class="sw seg-{v.id}"></span>
            <span class="lab">{v.label}</span>
            <span class="val">{split[v.id]} <span class="pc">{percent(split[v.id] / total)}</span></span>
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .vb { display: grid; gap: 10px; min-width: 0; }
  .none { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .bar { display: flex; gap: 2px; height: 14px; border-radius: 7px; overflow: hidden; }
  .seg { flex-basis: 0; min-width: 4px; }
  .seg:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: -2px; }
  .seg-harness { background: var(--cortex-warn); }
  .seg-model { background: var(--cortex-io); }
  .seg-environment { background: var(--cortex-text-3); }
  .seg-unattributed { background: var(--cortex-line-strong); }
  .legend { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 4px 14px; }
  .row { display: inline-flex; align-items: center; gap: 7px; padding: 3px 6px; border-radius: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text); text-decoration: none; }
  .row:hover { background: var(--cortex-surface-2); }
  .row:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .row.on { background: var(--cortex-surface-2); box-shadow: inset 0 0 0 1px var(--cortex-line-strong); }
  .row.zero { color: var(--cortex-text-3); }
  .sw { flex: none; width: 10px; height: 10px; border-radius: 3px; }
  .val { font-family: var(--cortex-font-data); }
  .pc { color: var(--cortex-text-3); }
</style>
