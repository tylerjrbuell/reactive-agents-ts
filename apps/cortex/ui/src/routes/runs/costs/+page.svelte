<script lang="ts">
  /**
   * Costs: where LLM spend and tokens go across runs, by what each call was for,
   * model, agent and day. The page owns the data and the URL (`?days=` and
   * `?agentId=`); `components/costs/` draw it and `lib/cost-rollup.ts` holds the
   * rules. Budgets (limits, alerts, the banner) live in `components/budgets/` and read the app-wide
   * `budgetState`; the rollup below them is recorded spend.
   */
  import { page } from "$app/stores";
  import CortexDeskShell from "$lib/components/CortexDeskShell.svelte";
  import CostsDashboard from "$lib/components/costs/CostsDashboard.svelte";
  import BudgetBanner from "$lib/components/budgets/BudgetBanner.svelte";
  import BudgetsSection from "$lib/components/budgets/BudgetsSection.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import PageHeader from "$lib/components/kit/PageHeader.svelte";
  import { COST_PERIODS, DEFAULT_COST_PERIOD, fetchCostRollup, type CostRollup } from "$lib/cost-rollup.js";

  const days = $derived.by(() => {
    const asked = Number.parseInt($page.url.searchParams.get("days") ?? "", 10);
    return COST_PERIODS.find((p) => p === asked) ?? DEFAULT_COST_PERIOD;
  });
  const agentId = $derived($page.url.searchParams.get("agentId")?.trim() || undefined);
  const hrefFor = (d: number): string => {
    const q = new URLSearchParams({ days: String(d) });
    if (agentId) q.set("agentId", agentId);
    return `/runs/costs?${q.toString()}`;
  };

  let rollup = $state<CostRollup | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let reloads = $state(0);

  // A newer request wins: a slow answer for an older URL never overwrites the page.
  $effect(() => {
    const d = days;
    const a = agentId;
    void reloads;
    let current = true;
    loading = true;
    error = null;
    fetchCostRollup(d, a)
      .then((r) => {
        if (current) rollup = r;
      })
      .catch((e: unknown) => {
        if (current) error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        if (current) loading = false;
      });
    return () => {
      current = false;
    };
  });
</script>

<svelte:head>
  <title>Costs · Cortex</title>
</svelte:head>

<CortexDeskShell class="bg-canvas">
  <div class="page">
    <div class="wrap">
      <PageHeader title="Costs" description="Where tokens and spend go: by what each model call was for, by model, agent and day. Local to this machine.">
        {#snippet actions()}
          <nav class="win" aria-label="Period">
            {#each COST_PERIODS as p (p)}
              <a href={hrefFor(p)} class:on={days === p} aria-current={days === p ? "true" : undefined} data-sveltekit-noscroll>{p} days</a>
            {/each}
          </nav>
          <IconButton icon="retry" label="Reload costs" disabled={loading} onclick={() => (reloads += 1)} />
          <Button icon="runs" href="/runs">All runs</Button>
        {/snippet}
      </PageHeader>
    </div>

    <div class="wrap body">
      <BudgetBanner />
      <div class="budgets"><BudgetsSection /></div>
      {#if error}
        <div class="note err" role="alert">
          <span>Could not load costs: {error}</span>
          <Button size="sm" onclick={() => (reloads += 1)}>Retry</Button>
        </div>
      {:else if rollup === null}
        <p class="note" role="status">Adding up model calls…</p>
      {:else}
        <div class:stale={loading} aria-busy={loading}>
          <CostsDashboard {rollup} />
        </div>
      {/if}
    </div>
  </div>
</CortexDeskShell>

<style>
  .page { position: relative; z-index: 1; height: 100%; min-height: 0; overflow-y: auto; }
  .wrap { max-width: 1280px; margin: 0 auto; }
  .body { padding: 0 32px 48px; }
  .budgets { margin-bottom: 24px; }
  .win { display: inline-flex; padding: 2px; border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); box-shadow: inset 0 0 0 1px var(--cortex-line); }
  .win a { padding: 4px 12px; border-radius: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); text-decoration: none; }
  .win a:hover { color: var(--cortex-text); }
  .win a.on { background: var(--cortex-surface-1); color: var(--cortex-text); box-shadow: 0 0 0 1px var(--cortex-line-strong); }
  .win a:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .note { margin: 24px 0; text-align: center; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .err { display: flex; justify-content: center; align-items: center; gap: 12px; color: var(--cortex-bad); }
  .stale { opacity: 0.6; transition: opacity var(--cortex-d-fast) var(--cortex-ease-out); }
  @media (prefers-reduced-motion: reduce) { .stale { transition: none; } }
</style>
