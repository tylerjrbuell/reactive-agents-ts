<script lang="ts">
  /**
   * Pre-turn compaction nudge chip shown calmly above the composer whenever
   * context utilization sits >= 70% of the input budget between turns.
   * Offers `Compact now`, plus `Compact & Retry` when the latest turn failed.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import type { CompactionNudgeView } from "$lib/chat-compaction.js";

  interface Props {
    nudge: CompactionNudgeView;
    showCompactRetry?: boolean;
    busy?: boolean;
    onCompactNow: () => void;
    onCompactRetry?: () => void;
  }

  const {
    nudge,
    showCompactRetry = false,
    busy = false,
    onCompactNow,
    onCompactRetry,
  }: Props = $props();
</script>

{#if nudge.show}
  <div class="nudge" role="status" data-testid="compaction-nudge-chip">
    <span class="nudge-ico"><Icon name="compress" size="sm" /></span>
    <span class="nudge-text">{nudge.label}</span>
    <div class="nudge-acts">
      <Button
        size="sm"
        variant="default"
        icon="compress"
        disabled={busy}
        onclick={onCompactNow}
        data-testid="compaction-nudge-btn"
      >
        Compact now
      </Button>
      {#if showCompactRetry && onCompactRetry}
        <Button
          size="sm"
          variant="primary"
          icon="retry"
          disabled={busy}
          onclick={onCompactRetry}
          data-testid="compaction-nudge-retry-btn"
        >
          Compact &amp; Retry
        </Button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .nudge {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    padding: 6px 10px;
    border-radius: var(--cortex-r-ctl);
    border: 1px solid color-mix(in srgb, var(--cortex-warn) 38%, var(--cortex-line));
    background: var(--cortex-warn-tint);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
  }
  .nudge-ico {
    display: inline-flex;
    color: var(--cortex-warn);
    flex-shrink: 0;
  }
  .nudge-text {
    flex: 1 1 180px;
    min-width: 0;
    font-variant-numeric: tabular-nums;
  }
  .nudge-acts {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
</style>
