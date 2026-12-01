<script lang="ts">
  /**
   * Run inspector Summary section "Cost by purpose": fetches the run's cost
   * breakdown once the run has settled and hands it to the view. A live run
   * shows a note instead (its total is provisional until the framework publishes
   * the final one); `settledKey` re-fetches when the run's status changes.
   */
  import { fetchRunCostBreakdown, type RunCostBreakdown } from "$lib/cost-rollup.js";
  import RunCostBreakdownView from "./RunCostBreakdownView.svelte";

  interface Props {
    runId: string;
    /** `RunStatus`: `loading` and `live` do not fetch. */
    status: string;
  }
  const { runId, status }: Props = $props();

  let breakdown = $state<RunCostBreakdown | null>(null);
  let error = $state<string | null>(null);
  let loaded = $state(false);

  $effect(() => {
    const id = runId;
    if (status === "loading" || status === "live") return;
    let current = true;
    error = null;
    fetchRunCostBreakdown(id)
      .then((b) => {
        if (current) {
          breakdown = b;
          loaded = true;
        }
      })
      .catch((e: unknown) => {
        if (current) error = e instanceof Error ? e.message : String(e);
      });
    return () => {
      current = false;
    };
  });
</script>

<section class="sec">
  <h3>Cost by purpose</h3>
  {#if status === "loading" || status === "live"}
    <p class="hint">{status === "live" ? "Shown when the run finishes: its cost is provisional until then." : "Loading the run…"}</p>
  {:else if error}
    <p class="hint err" role="alert">Could not load the cost breakdown: {error}</p>
  {:else if !loaded}
    <p class="hint" role="status">Reading the run's calls…</p>
  {:else if breakdown === null}
    <p class="hint">Cortex has no record of this run's cost.</p>
  {:else}
    <RunCostBreakdownView {breakdown} />
  {/if}
</section>

<style>
  h3 { margin: 0 0 8px; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .err { color: var(--cortex-bad); }
</style>
