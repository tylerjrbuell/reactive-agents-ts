<script lang="ts">
  /**
   * The messages sent to the running turn (steering), under the composer's text: each one reads
   * "Queued" until the kernel applies it, then "Applied at iteration N". They go when the turn ends
   * (an applied one stays in the turn's trace). State and rules: `chat-steering.ts`, `stores/chat-steering.ts`.
   */
  import { chatStore } from "$lib/stores/chat-store.js";
  import { chatSteering } from "$lib/stores/chat-steering.js";
  import { chipLabel } from "$lib/chat-steering.js";
  import { tooltip } from "$lib/actions/tooltip.js";

  const sessionId = $derived($chatStore.activeSessionId);
  const chips = $derived(
    sessionId ? ($chatSteering[sessionId]?.chips ?? []).filter((c) => c.status !== "applied") : [],
  );
</script>

{#if chips.length > 0}
  <ul class="steer-chips" data-testid="steering-chips" aria-label="Messages sent to the running turn">
    {#each chips as chip (chip.id)}
      <li class="chip" data-status={chip.status}>
        <span class="text" use:tooltip={chip.text}>{chip.text}</span>
        <span class="state" role="status">{chipLabel(chip)}</span>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .steer-chips { display: flex; flex-direction: column; gap: 4px; margin: 6px 14px 0; padding: 0; list-style: none; }
  .chip { display: flex; align-items: baseline; gap: 8px; min-width: 0; padding: 3px 8px; border: 1px solid var(--cortex-line); border-radius: 6px; background: var(--cortex-surface-2); font-size: var(--cortex-t-xs); }
  .chip[data-status="applied"] { border-color: color-mix(in srgb, var(--cortex-ok) 40%, var(--cortex-line)); }
  .text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cortex-text-1); }
  .state { flex-shrink: 0; color: var(--cortex-text-2); }
  .chip[data-status="applied"] .state { color: var(--cortex-ok); }
</style>
