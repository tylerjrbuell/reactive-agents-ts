<script lang="ts">
  /**
   * Subtle inline horizontal hairline separator for context compaction (both in-turn auto-compaction
   * and manual `/compact`). Transitions from an animated hairline shimmer (`compacting`) to a quiet,
   * persistent divider with before/after token savings (`done`).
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
    class="compact-divider"
    class:active
    data-testid="chat-compaction-indicator"
    data-phase={state.phase}
    role="status"
    aria-live="polite"
    aria-busy={active}
  >
    <span class="rule rule-left" aria-hidden="true"></span>
    <span class="center">
      <span class="ico" class:pulse={active}>
        <Icon name="compress" size="sm" />
      </span>
      <span class="label">{label}</span>
    </span>
    <span class="rule rule-right" aria-hidden="true"></span>
  </div>
{/if}

<style>
  .compact-divider {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    padding: 6px 0;
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    transition: color var(--cortex-d-fast);
  }
  .compact-divider.active {
    color: var(--cortex-text-2);
  }
  .rule {
    position: relative;
    flex: 1;
    max-width: 12rem;
    min-width: 24px;
    height: 1px;
    overflow: hidden;
  }
  .rule-left {
    background: linear-gradient(90deg, transparent, var(--cortex-line));
  }
  .rule-right {
    background: linear-gradient(270deg, transparent, var(--cortex-line));
  }
  .compact-divider.active .rule::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, transparent, var(--cortex-accent), transparent);
    background-size: 60% 100%;
    background-repeat: no-repeat;
    animation: compact-hairline 1.6s cubic-bezier(0.37, 0, 0.63, 1) infinite;
  }
  .center {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
  }
  .ico {
    display: inline-flex;
    color: var(--cortex-text-3);
    flex-shrink: 0;
    transition: color var(--cortex-d-fast);
  }
  .compact-divider.active .ico {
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
    font-variant-numeric: tabular-nums;
  }
  @keyframes compact-pulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(0.86); opacity: 0.65; }
  }
  @keyframes compact-hairline {
    0% { background-position: -70% 0; }
    100% { background-position: 170% 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ico.pulse, .compact-divider.active .rule::after { animation: none; }
    .compact-divider.active .rule::after { background-position: 50% 0; opacity: 0.5; }
  }
  :global(html[data-motion="reduce"]) .ico.pulse,
  :global(html[data-motion="reduce"]) .compact-divider.active .rule::after { animation: none; }
  :global(html[data-motion="reduce"]) .compact-divider.active .rule::after { background-position: 50% 0; opacity: 0.5; }
</style>
