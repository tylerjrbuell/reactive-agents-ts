<script lang="ts">
  /**
   * The Costs page body: totals for the period, then one breakdown at a time by
   * purpose, model, agent or day. Dumb: it draws the `CostRollup` it is given;
   * the page owns fetching and the period. Says plainly when there is nothing
   * to show, when spend is a lower bound and when the run cap cut the window.
   */
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import Tabs from "$lib/components/kit/Tabs.svelte";
  import StatGrid from "$lib/components/settings/StatGrid.svelte";
  import { allLocalModels, cacheSavingsSummary, mixedLocalNote, COST_GROUPS, GROUP_LABEL, partialNote, spendText, tokensText, type CostGroup, type CostRollup } from "$lib/cost-rollup.js";
  import { tabId, tabPanelId } from "$lib/tablist.js";
  import CostBars from "./CostBars.svelte";

  interface Props {
    rollup: CostRollup;
    /** Group shown first. */
    initialGroup?: CostGroup;
  }
  const { rollup, initialGroup = "purpose" }: Props = $props();

  // The prop only seeds the tab; the user's choice owns it afterwards.
  // svelte-ignore state_referenced_locally
  let group = $state<CostGroup>(initialGroup);
  const tabs = COST_GROUPS.map((g) => ({ id: g, label: GROUP_LABEL[g] }));
  const buckets = $derived({ purpose: rollup.byPurpose, model: rollup.byModel, agent: rollup.byAgent, day: rollup.byDay }[group]);
  const t = $derived(rollup.totals);
  const empty = $derived(rollup.sample.runs === 0);
  const local = $derived(allLocalModels(rollup.byModel));
  const note = $derived(partialNote(t, local));
  const mixedNote = $derived(mixedLocalNote(rollup.byModel, group));
  const cacheLine = $derived(cacheSavingsSummary(t));
  const stats = $derived([
    { label: "Spend", value: spendText(t, local), title: note || "Framework-priced spend over the period" },
    { label: "Tokens", value: tokensText(t) },
    ...(cacheLine ? [{ label: "Cache savings", value: cacheLine, title: "Prompt-cache read/write tokens and estimated USD saved" }] : []),
    { label: "Model calls", value: String(t.calls) },
    { label: "Runs", value: String(rollup.sample.runs) },
  ]);
  function onchange(id: string) {
    const next = COST_GROUPS.find((g) => g === id);
    if (next) group = next;
  }
</script>

<div class="cd" data-testid="costs-dashboard">
  {#if empty}
    <EmptyState title="No runs in this period" description="Spend appears here once agents have run. Cortex keeps the 50 most recent runs per agent, so older spend is not available." />
  {:else}
    <p class="sample" role="status" data-testid="costs-sample">
      {rollup.sample.runs} {rollup.sample.runs === 1 ? "run" : "runs"} in the last {rollup.days} days{rollup.agentId ? ` for agent ${rollup.agentId}` : ""}.{rollup.sample.capped ? ` Only the newest ${rollup.sample.limit} runs were read.` : ""}
      Cortex keeps the 50 most recent runs per agent.
    </p>
    {#if note}<p class="partial" role="status" data-testid="costs-partial">{note}</p>{/if}
    {#if mixedNote}<p class="sample" role="status" data-testid="costs-mixed">{mixedNote}</p>{/if}
    <Panel>
      <div class="stats"><StatGrid items={stats} /></div>
    </Panel>
    <Panel>
      <div class="body">
        <Tabs items={tabs} value={group} label="Group costs by" idBase="costs-group" {onchange} />
        <div role="tabpanel" id={tabPanelId("costs-group", group)} aria-labelledby={tabId("costs-group", group)}>
          <CostBars label="Cost by {GROUP_LABEL[group].toLowerCase()}" {group} {buckets} {local} />
        </div>
      </div>
    </Panel>
  {/if}
</div>

<style>
  .cd { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .sample, .partial { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .partial { color: var(--cortex-warn); }
  .stats { padding: 0; }
  .body { display: grid; gap: 12px; padding: 12px 16px 16px; }
</style>
