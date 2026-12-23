<script lang="ts">
  /**
   * Compact delegation dock above a Bot's Home Chat. Lists the most recent
   * `team.delegate` batches as `FleetDelegationCard`s so a user sees fan-out work
   * where the conversation happens. Renders nothing without batches; the list
   * scrolls inside a capped height so a populated dock never starves the chat.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import FleetDelegationCard from "$lib/components/autonomics/FleetDelegationCard.svelte";
  import { recentDelegationBatches, delegationDockLabel } from "$lib/home-delegations.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";

  interface Props {
    batches: readonly FleetDelegationBatch[];
    onInspectLeg: (batch: FleetDelegationBatch, legId: string | null) => void;
  }
  const { batches, onInspectLeg }: Props = $props();

  let open = $state(true);
  const recent = $derived(recentDelegationBatches(batches));
</script>

{#if recent.length > 0}
  <section class="dock" data-testid="bot-home-delegations" aria-label="Recent delegations">
    <button
      type="button"
      class="dock-toggle"
      aria-expanded={open}
      data-testid="bot-home-delegations-toggle"
      onclick={() => { open = !open; }}
    >
      <Icon name={open ? "down" : "chevron"} size="sm" />
      <span class="dock-label">{delegationDockLabel(recent.length, batches.length)}</span>
    </button>
    {#if open}
      <div class="dock-list">
        {#each recent as batch, i (batch.batchId)}
          <FleetDelegationCard {batch} {onInspectLeg} defaultExpanded={i === 0} />
        {/each}
      </div>
    {/if}
  </section>
{/if}

<style>
  .dock {
    display: flex;
    flex-direction: column;
    flex: 0 0 auto;
    min-width: 0;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
  }
  .dock-toggle {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 14px;
    border: 0;
    background: transparent;
    color: var(--cortex-text-2);
    font: inherit;
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    text-align: left;
  }
  .dock-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dock-list {
    display: grid;
    gap: 8px;
    padding: 0 14px 10px;
    max-height: 240px;
    overflow-y: auto;
    min-width: 0;
  }
</style>
