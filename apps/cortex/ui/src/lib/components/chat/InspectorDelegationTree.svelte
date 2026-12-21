<script lang="ts">
  /**
   * Nested Delegation Tree selector rendered at the top of the single unified
   * right-side Inspector (`ChatTraceDrawer.svelte`) whenever inspecting an
   * Orchestrator run that has child peer delegation legs (Issue #470, Slice B-2).
   *
   * Supports switching seamlessly between the Root Orchestrator turn and any
   * child peer Bot leg inside the same single drawer — never opening a second drawer.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    fetchRunDelegations,
    formatBudgetMeter,
    legStatusLabel,
    legStatusTone,
    narrowingBadgeLabel,
    teamworkPatternLabel,
    type DelegationLegRecord,
    type FleetDelegationBatch,
  } from "$lib/fleet-team.js";
  import { inspectedDelegation } from "$lib/stores/inspector-host.js";

  interface Props {
    /** Active turn's runId (used to auto-load delegations when none is explicitly focused). */
    activeRunId?: string | undefined;
  }

  let { activeRunId }: Props = $props();

  let fetchedBatch = $state<FleetDelegationBatch | null>(null);
  let localSelectedLegId = $state<string | null>(null);
  let lastFetchedRunId = "";

  const focused = $derived($inspectedDelegation);
  const activeBatch = $derived<FleetDelegationBatch | null>(focused?.batch ?? fetchedBatch);
  const selectedLegId = $derived<string | null>(
    focused ? focused.selectedLegId : localSelectedLegId,
  );
  const selectedLeg = $derived<DelegationLegRecord | null>(
    activeBatch && selectedLegId
      ? (activeBatch.legs.find((l) => l.legId === selectedLegId) ?? null)
      : null,
  );

  $effect(() => {
    const runId = activeRunId;
    if (focused || !runId || runId === lastFetchedRunId) return;
    lastFetchedRunId = runId;
    void fetchRunDelegations(runId).then((res) => {
      if (lastFetchedRunId !== runId) return;
      if (res.ok && res.data.legs.length > 0) {
        fetchedBatch = {
          batchId: res.data.legs[0]?.batchId ?? runId,
          parentRunId: res.data.parentRunId,
          parentBotId: res.data.parentBotId ?? "orchestrator",
          pattern: res.data.pattern ?? "fanout-synthesis",
          startedAt: res.data.legs[0]?.startedAt ?? Date.now(),
          totalCostUsd: res.data.totalCostUsd,
          totalBudgetCapUsd: res.data.legs.some((l) => l.budgetCapUsd !== null)
            ? res.data.legs.reduce((sum, l) => sum + (l.budgetCapUsd ?? 0), 0)
            : null,
          totalTokens: res.data.totalTokens,
          verifiedCount: res.data.verifiedCount,
          legs: res.data.legs,
        };
      } else {
        fetchedBatch = null;
      }
    });
  });

  function selectNode(legId: string | null): void {
    if (focused) {
      inspectedDelegation.set({ batch: focused.batch, selectedLegId: legId });
    } else {
      localSelectedLegId = legId;
    }
  }

  function clearTree(): void {
    inspectedDelegation.set(null);
    fetchedBatch = null;
    localSelectedLegId = null;
  }
</script>

{#if activeBatch && activeBatch.legs.length > 0}
  <section
    class="delegation-tree"
    aria-label="Delegation tree"
    data-testid="inspector-delegation-tree"
  >
    <div class="tree-head">
      <div class="tree-title-row">
        <Icon name="agents" size="sm" class="tree-hub" />
        <span class="tree-title">Delegation tree</span>
        <span class="tree-pattern">{teamworkPatternLabel(activeBatch.pattern)}</span>
      </div>
      {#if focused}
        <IconButton
          icon="x"
          label="Clear delegation tree"
          size="sm"
          onclick={clearTree}
        />
      {/if}
    </div>

    <ul class="tree-nodes" role="tree" aria-label="Orchestrator and peer legs">
      <!-- Root Orchestrator node -->
      <li role="treeitem" aria-selected={selectedLegId === null}>
        <button
          type="button"
          class="tree-node tree-root"
          class:selected={selectedLegId === null}
          onclick={() => selectNode(null)}
          data-testid="delegation-tree-root"
        >
          <span class="node-left">
            <Icon name="daemon" size="sm" />
            <span class="node-name">{activeBatch.parentBotId} (Root)</span>
          </span>
          <span class="node-right">
            <span class="node-mono">{formatBudgetMeter(activeBatch.totalCostUsd, activeBatch.totalBudgetCapUsd)}</span>
            <Badge tone="accent">{activeBatch.legs.length} legs</Badge>
          </span>
        </button>
      </li>

      <!-- Child peer Bot legs -->
      {#each activeBatch.legs as leg (leg.legId)}
        <li role="treeitem" aria-selected={selectedLegId === leg.legId}>
          <button
            type="button"
            class="tree-node tree-child"
            class:selected={selectedLegId === leg.legId}
            onclick={() => selectNode(leg.legId)}
            data-testid="delegation-tree-leg-{leg.legId}"
          >
            <span class="node-left">
              <span class="branch-line" aria-hidden="true">└</span>
              <span class="node-name">{leg.childBotName || leg.childBotId}</span>
            </span>
            <span class="node-right">
              <span class="node-mono">{formatBudgetMeter(leg.costUsd, leg.budgetCapUsd)}</span>
              <Badge tone={legStatusTone(leg.status)}>{legStatusLabel(leg.status)}</Badge>
              {#if leg.receiptVerified}
                <span class="node-verified" use:tooltip={"Verified child Receipt"}>
                  <Icon name="check-circle" size="sm" />
                </span>
              {/if}
            </span>
          </button>
        </li>
      {/each}
    </ul>

    <!-- Active node detail summary -->
    <div class="node-detail" data-testid="delegation-tree-detail">
      {#if selectedLeg}
        <div class="detail-top">
          <span class="detail-name">{selectedLeg.childBotName || selectedLeg.childBotId}</span>
          <span class="detail-posture">
            {narrowingBadgeLabel(selectedLeg.parentPosture, selectedLeg.childPosture)}
          </span>
        </div>
        {#if selectedLeg.brief}
          <p class="detail-brief">Brief: {selectedLeg.brief}</p>
        {/if}
        {#if selectedLeg.summary}
          <p class="detail-summary">{selectedLeg.summary}</p>
        {/if}
        <div class="detail-foot">
          <span class="detail-mono">
            {selectedLeg.verb} · {selectedLeg.tokensUsed.toLocaleString()} tok · Receipt: {selectedLeg.receiptVerified ? "verified" : selectedLeg.receiptStatus}
          </span>
          {#if selectedLeg.childRunId}
            <Button size="sm" variant="ghost" icon="external" href="/run/{encodeURIComponent(selectedLeg.childRunId)}">
              Open run
            </Button>
          {/if}
        </div>
      {:else}
        <div class="detail-top">
          <span class="detail-name">Root Orchestrator · {activeBatch.parentBotId}</span>
          <span class="detail-mono">{activeBatch.verifiedCount}/{activeBatch.legs.length} verified</span>
        </div>
        <div class="detail-foot">
          <span class="detail-mono">
            Run {activeBatch.parentRunId} · {activeBatch.totalTokens.toLocaleString()} tok
          </span>
          <Button size="sm" variant="ghost" icon="external" href="/run/{encodeURIComponent(activeBatch.parentRunId)}">
            Open run
          </Button>
        </div>
      {/if}
    </div>
  </section>
{/if}

<style>
  .delegation-tree {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
    flex-shrink: 0;
  }
  .tree-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tree-title-row {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .tree-title-row :global(.tree-hub) {
    color: var(--cortex-accent);
    flex-shrink: 0;
  }
  .tree-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .tree-pattern {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tree-nodes {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .tree-node {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
    cursor: pointer;
    text-align: left;
  }
  .tree-node:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .tree-node.selected {
    border-color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
  }
  .tree-child {
    padding-left: 16px;
  }
  .node-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .branch-line {
    font-family: var(--cortex-font-data);
    color: var(--cortex-text-3);
    flex-shrink: 0;
  }
  .node-name {
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .node-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .node-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
  }
  .node-verified {
    display: inline-flex;
    color: var(--cortex-ok);
  }
  .node-detail {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 8px 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
  }
  .detail-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .detail-name {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .detail-posture,
  .detail-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .detail-brief,
  .detail-summary {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    line-height: 1.4;
  }
  .detail-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
