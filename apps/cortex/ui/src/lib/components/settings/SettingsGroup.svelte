<script lang="ts">
  /**
   * One Settings section (also used by the Model page): a 17px title, one
   * line of copy, then its rows in a single panel (`SettingsRow` children).
   * `id` is the anchor the section nav links to.
   */
  import type { Snippet } from "svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import type { IconName } from "$lib/icons.js";

  interface Props {
    id: string;
    title: string;
    icon?: IconName;
    description?: string;
    /** Rich copy in place of `description` (inline code). */
    body?: Snippet;
    /** Render children without the row panel (custom layouts). */
    bare?: boolean;
    children: Snippet;
  }

  let { id, title, icon, description, body, bare = false, children }: Props = $props();
</script>

<section {id} class="sg" aria-labelledby="{id}-title">
  <h2 id="{id}-title" class="sg-title">
    {#if icon}<span class="sg-ico"><Icon name={icon} size="sm" /></span>{/if}
    <span>{title}</span>
  </h2>
  {#if body}<p>{@render body()}</p>{:else if description}<p>{description}</p>{/if}
  {#if bare}
    {@render children()}
  {:else}
    <div class="sg-rows">{@render children()}</div>
  {/if}
</section>

<style>
  .sg { scroll-margin-top: 16px; }
  .sg-title {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 4px;
    font-size: var(--cortex-t-lg);
    font-weight: 600;
    line-height: var(--cortex-lh-tight);
    color: var(--cortex-text);
  }
  .sg-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--cortex-text-3);
  }
  p { margin: 0 0 12px; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .sg-rows {
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
  }
  .sg-rows > :global(*:not(:last-child)) { border-bottom: 1px solid var(--cortex-line); }
</style>
