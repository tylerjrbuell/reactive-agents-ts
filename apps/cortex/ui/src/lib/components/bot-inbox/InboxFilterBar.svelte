<script lang="ts">
  /**
   * Compact single-row horizontal filter bar for `/inbox`.
   * Overrides `.cx-control`'s default `width: 100%` so filter selects sit inline
   * with clean labels/widths, optional Clear button, and Refresh pinned inline right.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import type { SelectOption } from "$lib/select.js";

  interface Props {
    agentId: string;
    status: string;
    gateStatus: string;
    outcome: string;
    agentOptions: readonly SelectOption[];
    statusOptions: readonly SelectOption[];
    gateStatusOptions: readonly SelectOption[];
    outcomeOptions: readonly SelectOption[];
    filtersApplied: boolean;
    loading: boolean;
    onFilterChange: () => void;
    onClear: () => void;
    onRefresh: () => void;
  }

  let {
    agentId = $bindable(""),
    status = $bindable(""),
    gateStatus = $bindable(""),
    outcome = $bindable(""),
    agentOptions,
    statusOptions,
    gateStatusOptions,
    outcomeOptions,
    filtersApplied,
    loading,
    onFilterChange,
    onClear,
    onRefresh,
  }: Props = $props();
</script>

<div class="filter-bar" role="region" aria-label="Inbox filters" data-testid="inbox-filter-bar">
  <div class="filter-group">
    <div class="filter-item">
      <label class="filter-label" for="inbox-agent-filter">Agent</label>
      <Select
        id="inbox-agent-filter"
        aria-label="Filter by agent"
        class="inbox-select"
        bind:value={agentId}
        options={agentOptions}
        onchange={() => onFilterChange()}
      />
    </div>

    <div class="filter-item">
      <label class="filter-label" for="inbox-status-filter">Work item</label>
      <Select
        id="inbox-status-filter"
        aria-label="Filter by work item status"
        class="inbox-select"
        bind:value={status}
        options={statusOptions}
        onchange={() => onFilterChange()}
      />
    </div>

    <div class="filter-item">
      <label class="filter-label" for="inbox-gate-filter">Gate</label>
      <Select
        id="inbox-gate-filter"
        aria-label="Filter by decision gate status"
        class="inbox-select"
        bind:value={gateStatus}
        options={gateStatusOptions}
        onchange={() => onFilterChange()}
      />
    </div>

    <div class="filter-item">
      <label class="filter-label" for="inbox-outcome-filter">Stimulus</label>
      <Select
        id="inbox-outcome-filter"
        aria-label="Filter by stimulus outcome"
        class="inbox-select"
        bind:value={outcome}
        options={outcomeOptions}
        onchange={() => onFilterChange()}
      />
    </div>

    {#if filtersApplied}
      <Button variant="ghost" size="sm" icon="x" onclick={onClear}>Clear filters</Button>
    {/if}
  </div>

  <div class="filter-actions">
    <Button size="field" icon="retry" onclick={onRefresh} disabled={loading}>
      {loading ? "Refreshing…" : "Refresh"}
    </Button>
  </div>
</div>

<style>
  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 12px;
    width: 100%;
    padding: 8px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
    box-sizing: border-box;
  }
  .filter-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .filter-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .filter-label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .filter-item :global(.inbox-select) {
    width: auto;
    min-width: 148px;
    max-width: 210px;
  }
  .filter-actions {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  @media (max-width: 640px) {
    .filter-item {
      flex: 1 1 100%;
    }
    .filter-item :global(.inbox-select) {
      flex: 1 1 auto;
      max-width: none;
    }
  }
</style>
