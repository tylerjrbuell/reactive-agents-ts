<script lang="ts">
  /**
   * Inline context compaction indicator rendered right in front of the last message's loading state
   * (ChatModelWait / Thinking) or at the thread tail during manual `/compact`.
   * Transitions smoothly from `compacting` (animated sweep + compress pulse) to `done` (quiet settled pill).
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import { compactionLabel, type CompactionState } from "$lib/chat-compaction.js";

  interface Props {
    state: CompactionState;
  }
  const { state }: Props = $props();

  const label = $derived(compactionLabel(state));
  const active = $derived(state.phase === "compacting");
</script>

{#if state.phase !== "idle"}
  <div
    class="compact-row"
    class:active
    data-testid="chat-compaction-indicator"
    data-phase={state.phase}
    role="status"
    aria-live="polite"
    aria-busy={active}
  >
    <span class="ico" class:pulse={active}>
      <Icon name={active ? "compress" : "check"} size="sm" />
    </span>
    <span class="label">{label}</span>
    {#if active}
      <span class="chat-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="compact-sweep" aria-hidden="true"></span>
    {/if}
  </div>
{/if}

<style>
  .compact-row {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    width: fit-content;
    max-width: 100%;
    padding: 5px 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    overflow: hidden;
  }
  .compact-row.active {
    border-color: color-mix(in srgb, var(--cortex-accent) 42%, var(--cortex-line));
    background: color-mix(in srgb, var(--cortex-accent-tint) 65%, var(--cortex-surface-1));
    color: var(--cortex-text);
  }
  .ico {
    display: inline-flex;
    color: var(--cortex-ok);
    flex-shrink: 0;
  }
  .compact-row.active .ico {
    color: var(--cortex-accent);
  }
  .ico.pulse {
    animation: compact-pulse 1.6s ease-in-out infinite;
  }
  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chat-dots {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    color: var(--cortex-accent);
  }
  .compact-sweep {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    pointer-events: none;
    background: linear-gradient(90deg, transparent, var(--cortex-accent), var(--cortex-io), transparent);
    background-size: 55% 100%;
    background-repeat: no-repeat;
    animation: compact-sweep 1.8s cubic-bezier(0.37, 0, 0.63, 1) infinite;
  }
  @keyframes compact-pulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(0.84); opacity: 0.7; }
  }
  @keyframes compact-sweep {
    0% { background-position: -60% 0; }
    100% { background-position: 160% 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ico.pulse, .compact-sweep { animation: none; }
    .compact-sweep { background-position: 50% 0; opacity: 0.5; }
  }
  :global(html[data-motion="reduce"]) .ico.pulse,
  :global(html[data-motion="reduce"]) .compact-sweep { animation: none; }
  :global(html[data-motion="reduce"]) .compact-sweep { background-position: 50% 0; opacity: 0.5; }
</style>
