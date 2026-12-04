<script lang="ts">
  /**
   * The steering messages the kernel applied to a turn's run, one row each: what the user said and
   * the iteration whose model call was the first to see it. Shown in the thread and in the Steps tab.
   */
  import type { SteeringRow } from "$lib/chat-steering.js";
  import { tooltip } from "$lib/actions/tooltip.js";

  interface Props {
    rows: readonly SteeringRow[] | undefined;
  }
  const { rows }: Props = $props();
</script>

{#if rows && rows.length > 0}
  <ul class="rows" data-testid="steering-rows" aria-label="Messages you sent while this ran">
    {#each rows as row (row.id)}
      <li class="row">
        <span class="who">You steered</span>
        {#if row.text}<span class="text" use:tooltip={row.text}>{row.text}</span>{/if}
        <span class="at">Applied at iteration {row.iteration}</span>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .rows { display: flex; flex-direction: column; gap: 4px; margin: 6px 0; padding: 0; list-style: none; }
  .row { display: flex; align-items: baseline; gap: 8px; min-width: 0; padding: 2px 0 2px 10px; border-left: 2px solid var(--cortex-accent); font-size: var(--cortex-t-xs); }
  .who { flex-shrink: 0; color: var(--cortex-accent); }
  .text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cortex-text-1); }
  .at { flex-shrink: 0; margin-left: auto; color: var(--cortex-text-2); }
</style>
