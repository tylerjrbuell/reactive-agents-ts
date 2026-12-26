<script lang="ts">
  /**
   * Compact collapsible checklist for a `PendingApprovalBatch` (Item 341 Wave B).
   * Lets operators toggle individual parallel tool calls before approving in one resume.
   */
  import {
    approvalEffectLabelOf,
    approvalToneOf,
    type PendingApprovalItemWire,
  } from "@reactive-agents/ui-core";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    items: readonly PendingApprovalItemWire[];
    overrides: Readonly<Record<string, boolean>>;
    onToggle: (gateId: string, checked: boolean) => void;
  }

  const { items, overrides, onToggle }: Props = $props();

  let open = $state(true);
  const isChecked = (gateId: string): boolean => overrides[gateId] ?? true;
  const selectedCount = $derived(items.filter((it) => isChecked(it.gateId)).length);
</script>

<div class="batch" data-testid="approval-batch-list">
  <button
    type="button"
    class="batch-head"
    aria-expanded={open}
    onclick={() => (open = !open)}
  >
    <Icon name="checklist" size="sm" />
    <span>{items.length} parallel calls waiting</span>
    <span class="batch-count">{selectedCount}/{items.length} approved</span>
    <span class="chev" class:open><Icon name="chevron" size="sm" /></span>
  </button>
  {#if open}
    <ul class="batch-items">
      {#each items as item (item.gateId)}
        {@const checked = isChecked(item.gateId)}
        {@const itemEffect = approvalEffectLabelOf(item)}
        {@const itemTone = approvalToneOf(item)}
        <li class="batch-item" data-testid="batch-item-{item.gateId}">
          <label class="batch-label">
            <input
              type="checkbox"
              {checked}
              data-testid="batch-item-toggle-{item.gateId}"
              onchange={(e) => onToggle(item.gateId, (e.currentTarget as HTMLInputElement).checked)}
            />
            <span class="batch-tool">{item.toolName}</span>
            <Badge tone={itemTone === "danger" ? "bad" : itemTone === "warn" ? "warn" : "neutral"}>
              {itemEffect}
            </Badge>
            {#if item.reason}
              <span class="batch-reason">{item.reason}</span>
            {/if}
          </label>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .batch {
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    overflow: hidden;
  }
  .batch-head {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    border: none;
    background: transparent;
    color: var(--cortex-text);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    text-align: left;
  }
  .batch-count {
    margin-left: auto;
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .chev {
    display: inline-flex;
    transition: transform 140ms ease;
  }
  .chev.open {
    transform: rotate(90deg);
  }
  .batch-items {
    list-style: none;
    margin: 0;
    padding: 4px 10px 8px;
    border-top: 1px solid var(--cortex-line);
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .batch-label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: var(--cortex-t-xs);
    cursor: pointer;
  }
  .batch-tool {
    font-family: var(--cortex-font-data);
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .batch-reason {
    color: var(--cortex-text-3);
    font-size: var(--cortex-t-xs);
  }
</style>
