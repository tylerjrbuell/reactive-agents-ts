<script lang="ts">
  /**
   * Compact inline autonomous run outcome card surfaced inside a Bot's Home
   * Chat view (Issue #470, Slice A). Clicking `Inspect` opens the single
   * unified right-side Inspector drawer focused on this run.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { formatInboxTimestamp } from "$lib/bot-inbox.js";
  import {
    formatRunCost,
    formatRunDuration,
    runStatusLabel,
    runStatusTone,
    truncateRunSummary,
    type BotAutonomousRunCard,
  } from "$lib/bot-home-chat.js";

  interface Props {
    run: BotAutonomousRunCard;
    onInspect: (run: BotAutonomousRunCard) => void;
  }

  const { run, onInspect }: Props = $props();
</script>

<article class="run-card" data-testid="autonomous-run-card-{run.runId}">
  <div class="run-top">
    <div class="run-badges">
      <Badge tone={runStatusTone(run.status)}>{runStatusLabel(run.status)}</Badge>
      <span class="run-trigger" use:tooltip={run.triggerLabel}>{run.triggerLabel}</span>
    </div>
    <div class="run-metrics">
      <span class="run-mono" use:tooltip={"Duration"}>{formatRunDuration(run.durationMs)}</span>
      <span class="run-sep" aria-hidden="true">·</span>
      <span class="run-mono" use:tooltip={"Cost"}>{formatRunCost(run.costUsd, run.costComplete)}</span>
      <span class="run-sep" aria-hidden="true">·</span>
      <span class="run-mono">{formatInboxTimestamp(run.startedAt)}</span>
    </div>
  </div>
  <div class="run-body">
    <p class="run-summary">{truncateRunSummary(run.summary, 150)}</p>
    <div class="run-actions">
      <Button
        size="sm"
        variant="ghost"
        icon="eye"
        onclick={() => onInspect(run)}
        data-testid="inspect-run-{run.runId}"
      >
        Inspect
      </Button>
    </div>
  </div>
</article>

<style>
  .run-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 9px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .run-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .run-badges {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .run-trigger {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .run-metrics {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .run-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
  }
  .run-sep {
    color: var(--cortex-text-3);
    font-size: var(--cortex-t-2xs);
  }
  .run-body {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
  }
  .run-summary {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
    line-height: 1.45;
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .run-actions {
    flex-shrink: 0;
  }
</style>
