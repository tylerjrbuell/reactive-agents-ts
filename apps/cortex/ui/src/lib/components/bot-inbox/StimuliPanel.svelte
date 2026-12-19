<script lang="ts">
  /**
   * Read-only stream of C1 RunLedger `StimulusEvaluated` wakeup/suppression facts.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    formatInboxTimestamp,
    stimulusOutcomeLabel,
    stimulusOutcomeTone,
    type BotInboxStimulus,
  } from "$lib/bot-inbox.js";

  interface Props {
    stimuli: readonly BotInboxStimulus[];
    onSelectWorkItem?: (workItemId: string) => void;
  }

  let { stimuli, onSelectWorkItem }: Props = $props();
</script>

<section class="panel" aria-label="Wakeups and stimuli">
  <header class="panel-head">
    <h2>Wakeups & stimuli</h2>
    <Badge tone="neutral" data>{stimuli.length}</Badge>
  </header>

  {#if stimuli.length === 0}
    <EmptyState
      icon="bolt"
      title="No stimulus evaluations"
      description="Trigger evaluations (fired, deduped, debounced, quiet hours, or suppressed) will appear here."
    />
  {:else}
    <ul class="list">
      {#each stimuli as stim (stim.evaluationId)}
        <li class="row">
          <div class="row-top">
            <div class="left">
              <Badge tone={stimulusOutcomeTone(stim.outcome)}>{stimulusOutcomeLabel(stim.outcome)}</Badge>
              <span class="rule">{stim.ruleId}</span>
              <span class="entity">{stim.entityKey}</span>
            </div>
            <span class="time">{formatInboxTimestamp(stim.timestamp)}</span>
          </div>

          {#if stim.reason}
            <p class="reason">{stim.reason}</p>
          {/if}

          <div class="meta">
            {#if stim.workItemId}
              {#if onSelectWorkItem}
                <button
                  type="button"
                  class="meta-link"
                  onclick={() => onSelectWorkItem(stim.workItemId ?? "")}
                >
                  <Icon name="inbox" size="sm" />
                  <span>Work item {stim.workItemId}</span>
                </button>
              {:else}
                <span class="mono">Work item {stim.workItemId}</span>
              {/if}
            {/if}
            {#if stim.runId}
              <a class="meta-link" href="/run/{encodeURIComponent(stim.runId)}">
                <Icon name="external" size="sm" />
                <span>Run {stim.runId}</span>
              </a>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .panel-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .panel-head h2 {
    margin: 0;
    font-size: var(--cortex-t-md);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
  }
  .row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .left {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .rule {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text);
  }
  .entity {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .time {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .reason {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .meta-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-accent);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    text-decoration: none;
    cursor: pointer;
  }
  .meta-link:hover {
    text-decoration: underline;
  }
</style>
