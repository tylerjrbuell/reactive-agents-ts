<script lang="ts">
  /**
   * The persistent budget banner (Costs page): shown while any enabled day or month budget is near its
   * limit (warn) or used up (bad), with the words from `lib/budgets.ts`. It stays until spend drops
   * back (a reset, a higher limit); a toast is the moment, this is the state.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { bannerOf } from "$lib/budgets.js";
  import { budgetState } from "$lib/stores/budget-watcher.js";

  const banner = $derived(bannerOf($budgetState?.budgets ?? []));
</script>

{#if banner}
  <div class="banner" data-tone={banner.tone} role={banner.tone === "bad" ? "alert" : "status"} data-testid="budget-banner">
    <Icon name="alert" />
    <p>{banner.text}</p>
  </div>
{/if}

<style>
  .banner { display: flex; gap: 10px; align-items: flex-start; margin: 0 0 16px; padding: 12px 14px; border-radius: var(--cortex-r-panel); font-size: var(--cortex-t-sm); box-shadow: inset 0 0 0 1px var(--cortex-line); }
  .banner p { margin: 0; color: var(--cortex-text); }
  .banner[data-tone="warn"] { background: var(--cortex-warn-tint); color: var(--cortex-warn); box-shadow: inset 0 0 0 1px var(--cortex-warn); }
  .banner[data-tone="bad"] { background: var(--cortex-bad-tint); color: var(--cortex-bad); box-shadow: inset 0 0 0 1px var(--cortex-bad); }
</style>
