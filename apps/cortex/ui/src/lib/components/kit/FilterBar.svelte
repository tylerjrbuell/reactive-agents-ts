<script lang="ts">
  /**
   * Single-row flex-wrap filter bar with a right-pinned actions slot.
   * Uses the Bench surface-1 + 1px hairline framing by default; pass
   * `framed={false}` for borderless inline toolbars (e.g. Runs).
   */
  import type { Snippet } from "svelte";

  interface Props {
    ariaLabel?: string;
    dataTestId?: string;
    framed?: boolean;
    class?: string;
    children: Snippet;
    actions?: Snippet;
  }

  let {
    ariaLabel = "Filters",
    dataTestId,
    framed = true,
    class: className = "",
    children,
    actions,
  }: Props = $props();
</script>

<div
  class="cx-filter-bar {className}"
  class:cx-filter-bar-framed={framed}
  role="region"
  aria-label={ariaLabel}
  data-testid={dataTestId}
>
  <div class="cx-filter-bar-fields">{@render children()}</div>
  {#if actions}
    <div class="cx-filter-bar-actions">{@render actions()}</div>
  {/if}
</div>

<style>
  .cx-filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    width: 100%;
    box-sizing: border-box;
  }
  .cx-filter-bar-framed {
    padding: 8px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
  }
  .cx-filter-bar-fields {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .cx-filter-bar-actions {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
</style>
