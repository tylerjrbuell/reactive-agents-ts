<script lang="ts">
  /**
   * Inline glass-box context compaction divider/pill (both in-turn auto-compaction
   * and manual `/compact`). Transitions from an animated hairline shimmer (`compacting`)
   * to a calm, expandable glass-box pill (`Compacted 24k → 8k · kept pinned tools, skills & facts`)
   * showing what was preserved and how much context was reclaimed.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    compactionPillLabel,
    formatCompactionTokens,
    formatKeptList,
    type CompactionState,
  } from "$lib/chat-compaction.js";

  interface Props {
    state: CompactionState;
  }
  const { state }: Props = $props();

  const label = $derived(compactionPillLabel(state));
  const active = $derived(state.phase === "compacting");
  const keptText = $derived(formatKeptList(state.kept));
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
    {#if active}
      <span class="center">
        <span class="ico pulse">
          <Icon name="compress" size="sm" />
        </span>
        <span class="label">{label}</span>
      </span>
    {:else}
      <details class="pill-details" data-testid="compaction-glass-pill">
        <summary class="center pill-summary">
          <span class="ico">
            <Icon name="compress" size="sm" />
          </span>
          <span class="label">{label}</span>
          <span class="chev" aria-hidden="true"><Icon name="chevron" size="sm" /></span>
        </summary>
        <div class="pill-body" data-testid="compaction-glass-details">
          <span>Kept: <strong>{keptText}</strong></span>
          {#if state.tokensBefore !== undefined && state.tokensAfter !== undefined}
            <span class="mono">
              {formatCompactionTokens(state.tokensBefore)} → {formatCompactionTokens(state.tokensAfter)} tokens
            </span>
          {/if}
          {#if state.count !== undefined && state.count > 0}
            <span>{state.count} {state.count === 1 ? "item" : "items"} condensed</span>
          {/if}
          {#if state.reason}
            <span class="reason">Trigger: {state.reason}</span>
          {/if}
        </div>
      </details>
    {/if}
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
    max-width: 10rem;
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
  .pill-details {
    max-width: min(100%, 38rem);
  }
  .pill-summary {
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    cursor: pointer;
    list-style: none;
    user-select: none;
    transition: border-color var(--cortex-d-fast), color var(--cortex-d-fast);
  }
  .pill-summary::-webkit-details-marker {
    display: none;
  }
  .pill-summary:hover {
    border-color: var(--cortex-line-strong);
    color: var(--cortex-text);
  }
  .pill-details[open] .chev {
    transform: rotate(90deg);
  }
  .pill-body {
    margin-top: 6px;
    padding: 8px 12px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    font-size: 11px;
  }
  .pill-body strong {
    color: var(--cortex-text);
    font-weight: 500;
  }
  .mono {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
  }
  .reason {
    color: var(--cortex-text-3);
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
  .chev {
    display: inline-flex;
    color: var(--cortex-text-3);
    transition: transform var(--cortex-d-fast);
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
