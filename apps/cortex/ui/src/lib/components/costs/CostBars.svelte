<script lang="ts">
  /**
   * One breakdown as horizontal bars: a title, an optional line under it, a bar
   * sized by spend (by tokens when nothing in the list costs anything), then the
   * spend and tokens as text. The bar is decoration (`aria-hidden`); the numbers
   * carry the meaning, so it reads the same in light and dark and to a screen
   * reader. Dumb: used by the run view and the Costs page.
   */
  import { barBasis, barWidths, bucketTitle, purposeNote, spendText, tokensText, type CostBucket, type CostGroup } from "$lib/cost-rollup.js";
  import { isLocalProviderId, providerOfModelKey } from "$lib/local-cost.js";

  interface Props {
    /** Accessible name of the list. */
    label: string;
    group: CostGroup;
    buckets: readonly CostBucket[];
    /** Every model in the sample runs locally, so a zero spend reads `free (local)`. */
    local?: boolean;
  }
  const { label, group, buckets, local = false }: Props = $props();
  // A model bucket knows its own provider (`provider/model` key); other groups use the sample-wide flag.
  const localOf = (b: CostBucket): boolean => (group === "model" ? isLocalProviderId(providerOfModelKey(b.key)) : local);

  const widths = $derived(barWidths(buckets));
  const basis = $derived(barBasis(buckets));
  const noteOf = (b: CostBucket): string => (group === "purpose" ? purposeNote(b.key) : `${b.calls} ${b.calls === 1 ? "call" : "calls"}${b.runs > 1 ? ` in ${b.runs} runs` : ""}`);
</script>

<div class="cb" data-testid="cost-bars">
  <ul aria-label={label}>
    {#each buckets as b (b.key)}
      <li class:other={group === "purpose" && b.key === "unattributed"}>
        <span class="lab">
          <span class="name" class:data={group !== "purpose"}>{bucketTitle(group, b)}</span>
          <span class="note">{noteOf(b)}</span>
        </span>
        <span class="track" aria-hidden="true"><span class="fill" style:width="{widths.get(b.key) ?? 0}%"></span></span>
        <span class="num">
          <b>{spendText(b, localOf(b))}</b>
          <span class="tok">{tokensText(b)} tokens</span>
        </span>
      </li>
    {/each}
  </ul>
  <p class="basis">Bars show {basis === "spend" ? "share of spend" : "share of tokens (nothing here has a price)"}.</p>
</div>

<style>
  .cb { display: grid; gap: 6px; min-width: 0; }
  ul { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: minmax(120px, 1.1fr) minmax(40px, 1.2fr) minmax(0, auto); column-gap: 12px; row-gap: 2px; }
  li { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; padding: 5px 8px; border-radius: 6px; }
  li:hover { background: var(--cortex-surface-2); }
  .lab { display: grid; min-width: 0; }
  .name { font-size: var(--cortex-t-sm); color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .name.data { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
  .note { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .track { display: block; height: 8px; border-radius: 4px; background: var(--cortex-surface-3); overflow: hidden; }
  .fill { display: block; height: 100%; border-radius: 4px; background: var(--cortex-io); }
  .other .fill { background: var(--cortex-line-strong); }
  .num { display: grid; justify-items: end; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); white-space: nowrap; }
  .num b { color: var(--cortex-text); font-weight: 600; }
  /* The token detail is the long cell ("15.3k (15.2k in, 117 out) tokens"): it wraps inside its column rather than pushing the row past a narrow panel. */
  .tok { color: var(--cortex-text-3); white-space: normal; text-align: right; }
  .basis { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
