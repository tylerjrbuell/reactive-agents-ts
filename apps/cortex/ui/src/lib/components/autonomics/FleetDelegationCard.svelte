<script lang="ts">
  /**
   * Compact inline collapsible Orchestrator Delegation Card rendered inside
   * Bot Home Chat (Issue #470, Slice B-2). Shows each peer leg with model/tier
   * pill, status badge, carved-out budget meter (`$0.02 / $0.10`), narrowed
   * posture badge, verified Receipt checkmark, and click-to-Inspect opening
   * that leg inside the single unified right-side Inspector.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    budgetUsagePct,
    formatBudgetMeter,
    legStatusLabel,
    legStatusTone,
    narrowingBadgeLabel,
    teamworkPatternLabel,
    type DelegationLegRecord,
    type FleetDelegationBatch,
  } from "$lib/fleet-team.js";

  interface Props {
    batch: FleetDelegationBatch;
    onInspectLeg: (batch: FleetDelegationBatch, legId: string | null) => void;
    defaultExpanded?: boolean;
  }

  let { batch, onInspectLeg, defaultExpanded = true }: Props = $props();
  let expanded = $state(true);

  $effect(() => {
    expanded = defaultExpanded;
  });
</script>

<article class="delegation-card" data-testid="fleet-delegation-card-{batch.batchId}">
  <div class="del-head">
    <button
      type="button"
      class="del-toggle"
      aria-expanded={expanded}
      onclick={() => { expanded = !expanded; }}
      data-testid="delegation-toggle-{batch.batchId}"
    >
      <Icon name={expanded ? "down" : "chevron"} size="sm" />
      <Icon name="agents" size="sm" class="del-hub-icon" />
      <span class="del-title">{teamworkPatternLabel(batch.pattern)}</span>
      <span class="del-meta">
        {batch.legs.length} {batch.legs.length === 1 ? "leg" : "legs"} ·
        {formatBudgetMeter(batch.totalCostUsd, batch.totalBudgetCapUsd)} ·
        {batch.verifiedCount}/{batch.legs.length} verified
      </span>
    </button>
    <Button
      size="sm"
      variant="ghost"
      icon="eye"
      onclick={() => onInspectLeg(batch, null)}
      data-testid="inspect-delegation-root-{batch.batchId}"
    >
      Inspect tree
    </Button>
  </div>

  {#if expanded}
    <ul class="leg-list" aria-label="Delegated peer legs">
      {#each batch.legs as leg (leg.legId)}
        {@const pct = budgetUsagePct(leg.costUsd, leg.budgetCapUsd)}
        <li class="leg-row" data-testid="delegation-leg-{leg.legId}">
          <div class="leg-main">
            <div class="leg-top">
              <span class="leg-name">{leg.childBotName || leg.childBotId}</span>
              {#if leg.model || leg.tierProfile}
                <span class="leg-model">
                  {leg.model || "default"}{#if leg.tierProfile} · {leg.tierProfile}{/if}
                </span>
              {/if}
              <Badge tone={legStatusTone(leg.status)}>{legStatusLabel(leg.status)}</Badge>
              <span
                class="leg-posture"
                use:tooltip={"Monotonic ToolPolicyGate narrowing envelope"}
              >
                {narrowingBadgeLabel(leg.parentPosture, leg.childPosture)}
              </span>
              {#if leg.receiptVerified}
                <span
                  class="leg-receipt verified"
                  use:tooltip={"Child Receipt cryptographically verified"}
                  data-testid="leg-receipt-verified-{leg.legId}"
                >
                  <Icon name="check-circle" size="sm" />
                  <span>Receipt</span>
                </span>
              {:else}
                <span
                  class="leg-receipt pending"
                  use:tooltip={`Receipt status: ${leg.receiptStatus}`}
                >
                  <Icon name="circle" size="sm" />
                  <span>{leg.receiptStatus}</span>
                </span>
              {/if}
            </div>

            {#if leg.summary || leg.brief}
              <p class="leg-summary">{leg.summary || leg.brief}</p>
            {/if}
          </div>

          <div class="leg-right">
            <div class="budget-col" use:tooltip={"Carved-out child budget meter"}>
              <span class="budget-text">{formatBudgetMeter(leg.costUsd, leg.budgetCapUsd)}</span>
              {#if leg.budgetCapUsd !== null}
                <div class="budget-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct} aria-label="Carved-out budget used">
                  <div
                    class="budget-fill"
                    class:fill-warn={leg.status === "budget-stopped" || pct >= 90}
                    style="width: {pct}%"
                  ></div>
                </div>
              {/if}
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon="eye"
              onclick={() => onInspectLeg(batch, leg.legId)}
              data-testid="inspect-leg-{leg.legId}"
            >
              Inspect
            </Button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</article>

<style>
  .delegation-card {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    overflow: hidden;
    min-width: 0;
  }
  .del-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 12px;
    background: var(--cortex-surface-1);
    min-width: 0;
    flex-wrap: wrap;
  }
  .del-toggle {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-text);
    cursor: pointer;
    font: inherit;
    min-width: 0;
    flex: 1 1 220px;
    text-align: left;
  }
  .del-toggle :global(.del-hub-icon) {
    color: var(--cortex-accent);
    flex-shrink: 0;
  }
  .del-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    white-space: nowrap;
  }
  .del-meta {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .leg-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--cortex-line);
  }
  .leg-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px;
    border-bottom: 1px solid var(--cortex-line);
    min-width: 0;
    flex-wrap: wrap;
  }
  .leg-row:last-child {
    border-bottom: 0;
  }
  .leg-main {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    flex: 1 1 260px;
  }
  .leg-top {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .leg-name {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .leg-model,
  .leg-posture {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
  }
  .leg-receipt {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
  }
  .leg-receipt.verified {
    color: var(--cortex-ok);
  }
  .leg-receipt.pending {
    color: var(--cortex-text-3);
  }
  .leg-summary {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.4;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .leg-right {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }
  .budget-col {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 3px;
    min-width: 96px;
  }
  .budget-text {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    font-variant-numeric: tabular-nums;
  }
  .budget-bar {
    width: 92px;
    height: 4px;
    border-radius: 999px;
    background: var(--cortex-surface-3);
    overflow: hidden;
  }
  .budget-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--cortex-accent);
  }
  .budget-fill.fill-warn {
    background: var(--cortex-warn);
  }
</style>
