<script lang="ts">
  /**
   * Four-card summary strip for the Bot Inbox header.
   * Uses JetBrains Mono (`--cortex-font-data`) for tabular counts and calm Bench surfaces.
   */
  import type { BotInboxSummary } from "$lib/bot-inbox.js";

  interface Props {
    summary: BotInboxSummary;
  }

  let { summary }: Props = $props();
</script>

<section class="strip" aria-label="Bot inbox summary">
  <div class="metric" class:metric-warn={summary.needsYouCount > 0}>
    <span class="label">Needs you</span>
    <span class="value">{summary.needsYouCount}</span>
    <span class="hint">Work items awaiting operator input</span>
  </div>
  <div class="metric" class:metric-warn={summary.pendingGatesCount > 0}>
    <span class="label">Pending gates</span>
    <span class="value">{summary.pendingGatesCount}</span>
    <span class="hint">Open approvals, questions, decisions</span>
  </div>
  <div class="metric">
    <span class="label">Work items</span>
    <span class="value">{summary.workItemsTotal}</span>
    <span class="hint">{summary.activeWorkItemsCount} active across {summary.ledgerCount} {summary.ledgerCount === 1 ? "ledger" : "ledgers"}</span>
  </div>
  <div class="metric">
    <span class="label">Wakeups & stimuli</span>
    <span class="value">{summary.recentStimuliCount}</span>
    <span class="hint">{summary.firedCount} fired · {summary.suppressedCount} suppressed</span>
  </div>
</section>

<style>
  .strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 12px;
  }
  .metric {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 14px 16px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
  }
  .metric-warn {
    border-color: var(--cortex-warn);
  }
  .label {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .value {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-xl);
    font-weight: 600;
    line-height: var(--cortex-lh-tight);
    color: var(--cortex-text);
  }
  .metric-warn .value {
    color: var(--cortex-warn);
  }
  .hint {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
</style>
