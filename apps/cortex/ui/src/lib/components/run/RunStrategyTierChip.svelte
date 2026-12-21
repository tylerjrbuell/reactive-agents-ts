<script lang="ts">
  /**
   * Compact explainability card showing which reasoning strategy and model
   * tier profile were active for a run. Shows honest `"Not recorded"` when
   * legacy runs lack a field.
   */
  import { formatStrategyLabel, formatTierProfileLabel } from "$lib/bot-policy.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    strategy: string | null;
    switchedStrategy?: string | null;
    tierProfile: string | null;
    strategyLabel?: (id: string) => string;
  }

  let { strategy, switchedStrategy = null, tierProfile, strategyLabel }: Props = $props();

  const resolvedStrategy = $derived(
    strategy ? (strategyLabel ? strategyLabel(strategy) : formatStrategyLabel(strategy)) : null,
  );
  const resolvedSwitch = $derived(
    switchedStrategy
      ? strategyLabel
        ? strategyLabel(switchedStrategy)
        : formatStrategyLabel(switchedStrategy)
      : null,
  );
</script>

<div class="st-chip-card" data-testid="run-strategy-tier-chip">
  <span class="st-chip-ico"><Icon name="strategy" size="sm" /></span>
  <div class="st-chip-body">
    <span class="st-chip-pair">
      <span class="st-chip-k">Strategy</span>
      {#if resolvedStrategy}
        <Badge tone="accent" data>
          {resolvedStrategy}{#if resolvedSwitch} → {resolvedSwitch}{/if}
        </Badge>
      {:else}
        <Badge tone="neutral">Not recorded</Badge>
      {/if}
    </span>
    <span class="st-chip-pair">
      <span class="st-chip-k">Tier profile</span>
      {#if tierProfile}
        <Badge tone="io" data>{formatTierProfileLabel(tierProfile)}</Badge>
      {:else}
        <Badge tone="neutral">Not recorded</Badge>
      {/if}
    </span>
  </div>
</div>

<style>
  .st-chip-card {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 10px; border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2);
  }
  .st-chip-ico { color: var(--cortex-text-3); display: inline-flex; flex: none; }
  .st-chip-body { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; min-width: 0; }
  .st-chip-pair { display: inline-flex; align-items: center; gap: 6px; font-size: var(--cortex-t-xs); }
  .st-chip-k { color: var(--cortex-text-3); }
</style>
