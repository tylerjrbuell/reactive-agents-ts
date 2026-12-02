<script lang="ts">
  /**
   * Top-bar budget badge: appears only while an enabled day or month budget is near its limit or used
   * up, and links to the Costs page where budgets are listed and changed.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { bannerOf, COSTS_HREF } from "$lib/budgets.js";
  import { budgetState } from "$lib/stores/budget-watcher.js";

  const banner = $derived(bannerOf($budgetState?.budgets ?? []));
</script>

{#if banner}
  <a class="badge" href={COSTS_HREF} data-tone={banner.tone} use:tooltip={banner.text} data-testid="budget-badge">
    <Icon name="alert" size="sm" />
    <span>{banner.short}</span>
  </a>
{/if}

<style>
  .badge { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: var(--cortex-r-chip); font-size: var(--cortex-t-xs); font-weight: 500; text-decoration: none; white-space: nowrap; }
  .badge[data-tone="warn"] { background: var(--cortex-warn-tint); color: var(--cortex-warn); }
  .badge[data-tone="bad"] { background: var(--cortex-bad-tint); color: var(--cortex-bad); }
  .badge:hover { filter: brightness(1.1); }
  .badge:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  @media (max-width: 720px) { .badge span { display: none; } }
</style>
