<script lang="ts">
  /**
   * A run's "Cost by purpose": the breakdown the server's cost aggregation
   * returns (`GET /api/runs/:id/cost-breakdown`), as total, bars by purpose and
   * the models behind them. Dumb; `RunCostByPurpose` fetches it. States it says
   * plainly: no calls recorded, a run whose calls recorded no purpose, and a
   * partial total.
   */
  import { allLocalModels, cacheSavingsSummary, partialNote, spendText, tokensText, type RunCostBreakdown } from "$lib/cost-rollup.js";
  import CostBars from "./CostBars.svelte";

  interface Props {
    breakdown: RunCostBreakdown;
  }
  const { breakdown }: Props = $props();

  const empty = $derived(breakdown.totals.calls === 0 && breakdown.totals.tokens === 0 && breakdown.totals.costUsd === 0);
  const noPurpose = $derived(breakdown.source === "completed");
  const local = $derived(allLocalModels(breakdown.byModel));
  const note = $derived(partialNote(breakdown.totals, local));
  const cacheLine = $derived(cacheSavingsSummary(breakdown.totals));
</script>

<div data-testid="run-cost-breakdown">
  {#if empty}
    <p class="hint">No model calls with a cost were recorded for this run.</p>
  {:else}
    <p class="total"><b>{spendText(breakdown.totals, local)}</b><span>{tokensText(breakdown.totals)} tokens, {breakdown.totals.calls} {breakdown.totals.calls === 1 ? "call" : "calls"}</span></p>
    {#if cacheLine}<p class="cache-line" data-testid="run-cost-cache-savings">{cacheLine}</p>{/if}
    {#if note}<p class="hint" data-testid="run-cost-partial">{note}</p>{/if}
    {#if noPurpose}<p class="hint">This run was recorded without call purposes, so its calls show as unattributed.</p>{/if}
    <CostBars label="Cost by purpose" group="purpose" buckets={breakdown.byPurpose} {local} />
    {#if breakdown.byModel.length > 1}
      <h4>By model</h4>
      <CostBars label="Cost by model" group="model" buckets={breakdown.byModel} />
    {/if}
  {/if}
</div>

<style>
  .total { margin: 0 0 6px; display: flex; align-items: baseline; gap: 10px; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .total b { font-family: var(--cortex-font-data); font-size: var(--cortex-t-base, 14px); color: var(--cortex-text); font-weight: 600; }
  .hint { margin: 0 0 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .cache-line { margin: 0 0 6px; font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-ok); }
  h4 { margin: 12px 0 4px; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
</style>
