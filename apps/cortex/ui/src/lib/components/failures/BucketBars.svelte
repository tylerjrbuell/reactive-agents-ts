<script lang="ts">
  /**
   * One breakdown (a model, provider or strategy list, or the causes list) as
   * horizontal bars: label, a bar sized by problem runs and split by who is at fault,
   * then the numbers as text. Dumb. The label links to the filtered dashboard (the
   * active one clears it); the numbers read "problems of runs, rate".
   */
  import { barPercent, failuresHref, percent, stackSegments, withFilter, type FailureQuery, type FilterKey, type VerdictSplit } from "$lib/failures.js";

  /** One row to draw. */
  interface Row {
    readonly key: string;
    /** Machine value shown in mono (model id, cause id). */
    readonly label: string;
    /** Plain-language line under the label. */
    readonly note?: string | undefined;
    readonly problems: number;
    /** Runs the rate is over; absent for the causes list (share of problems instead). */
    readonly runs?: number;
    readonly rate?: number;
    readonly verdicts: VerdictSplit;
  }

  interface Props {
    /** Heading, also the list's accessible name. */
    title: string;
    filterKey: FilterKey;
    rows: readonly Row[];
    more?: number;
    query: FailureQuery;
  }
  const { title, filterKey, rows, more = 0, query }: Props = $props();

  const max = $derived(Math.max(0, ...rows.map((r) => r.problems)));
  const hrefOf = (key: string): string => failuresHref(withFilter(query, filterKey, key));
  const active = (key: string): boolean => query.filter[filterKey] === key;
</script>

<section class="bb" aria-label={title} data-testid="bucket-bars">
  <h3>{title}</h3>
  {#if rows.length === 0}
    <p class="none">Nothing to show.</p>
  {:else}
    <ul>
      {#each rows as r (r.key)}
        <li>
          <a class="row" class:on={active(r.key)} href={hrefOf(r.key)} aria-current={active(r.key) ? "true" : undefined} data-sveltekit-noscroll>
            <span class="lab">
              <span class="name">{r.label}</span>
              {#if r.note}<span class="note">{r.note}</span>{/if}
            </span>
            <span class="track" aria-hidden="true">
              <span class="fill" style:width="{barPercent(r.problems, max)}%">
                {#each stackSegments(r.verdicts) as s (s.id)}
                  <span class="part seg-{s.id}" style:flex-grow={s.count}></span>
                {/each}
              </span>
            </span>
            <span class="num">
              {#if r.runs !== undefined && r.rate !== undefined}
                <b>{r.problems}</b> of {r.runs}<span class="pc">{percent(r.rate)}</span>
              {:else}
                <b>{r.problems}</b>
              {/if}
            </span>
          </a>
        </li>
      {/each}
    </ul>
    {#if more > 0}<p class="more">and {more} more not shown</p>{/if}
  {/if}
</section>

<style>
  .bb { display: grid; gap: 6px; min-width: 0; }
  h3 { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  /* One column set for the whole list (rows take it by subgrid) so every bar track starts and ends at the same x whatever the count's width. */
  ul { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: minmax(120px, 1.1fr) minmax(60px, 1.4fr) auto; column-gap: 12px; row-gap: 1px; }
  li { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; }
  .none, .more { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .row { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; column-gap: 12px; padding: 5px 8px; border-radius: 6px; color: var(--cortex-text); text-decoration: none; }
  .row:hover { background: var(--cortex-surface-2); }
  .row:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .row.on { background: var(--cortex-surface-2); box-shadow: inset 0 0 0 1px var(--cortex-line-strong); }
  .lab { display: grid; min-width: 0; }
  .name { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .note { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .track { display: block; height: 8px; border-radius: 4px; background: var(--cortex-surface-3); overflow: hidden; }
  .fill { display: flex; height: 100%; gap: 1px; }
  .part { flex-basis: 0; min-width: 2px; }
  .seg-harness { background: var(--cortex-warn); }
  .seg-model { background: var(--cortex-io); }
  .seg-environment { background: var(--cortex-text-3); }
  .seg-unattributed { background: var(--cortex-line-strong); }
  .num { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); white-space: nowrap; text-align: right; }
  .num b { color: var(--cortex-text); font-weight: 600; }
  .pc { margin-left: 8px; color: var(--cortex-text-3); }
</style>
