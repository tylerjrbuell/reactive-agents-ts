<script lang="ts">
  /**
   * Read-only list of C1 RunLedger `WorkItem` facts with expandable transition history
   * fetched on demand from `GET /api/bot-inbox/work-items/:workItemId`.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    formatInboxTimestamp,
    workItemStatusLabel,
    workItemStatusTone,
    type BotInboxWorkItem,
    type BotInboxWorkItemDetail,
  } from "$lib/bot-inbox.js";

  interface Props {
    workItems: readonly BotInboxWorkItem[];
    selectedWorkItemId: string | null;
    selectedDetail: BotInboxWorkItemDetail | null;
    detailLoading: boolean;
    detailError: string;
    onToggleSelect: (workItemId: string) => void;
  }

  let {
    workItems,
    selectedWorkItemId,
    selectedDetail,
    detailLoading,
    detailError,
    onToggleSelect,
  }: Props = $props();
</script>

<section class="panel" aria-label="Work items">
  <header class="panel-head">
    <h2>Work items</h2>
    <Badge tone="neutral" data>{workItems.length}</Badge>
  </header>

  {#if workItems.length === 0}
    <EmptyState
      icon="inbox"
      title="No work items"
      description="Durable bot work items recorded in C1 runs.db files will appear here."
    />
  {:else}
    <ul class="list">
      {#each workItems as item (item.workItemId)}
        {@const isOpen = selectedWorkItemId === item.workItemId}
        <li class="card" class:card-open={isOpen}>
          <div class="row-top">
            <button
              type="button"
              class="title-btn"
              aria-expanded={isOpen}
              onclick={() => onToggleSelect(item.workItemId)}
            >
              <Icon name={isOpen ? "down" : "chevron"} size="sm" />
              <span class="title">{item.title}</span>
            </button>
            <div class="badges">
              <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
              {#if item.pendingGateCount > 0}
                <Badge tone="warn" data>{item.pendingGateCount} gate</Badge>
              {/if}
              <Badge tone="neutral" data>v{item.version}</Badge>
            </div>
          </div>

          {#if item.description}
            <p class="desc">{item.description}</p>
          {/if}

          <div class="meta">
            <span class="mono">{item.agentId}</span>
            <span class="mono">{item.workItemId}</span>
            <span class="mono">Updated {formatInboxTimestamp(item.updatedAt)}</span>
            {#if item.runId}
              <a class="run-link" href="/run/{encodeURIComponent(item.runId)}">
                <Icon name="external" size="sm" />
                <span>Run {item.runId}</span>
              </a>
            {/if}
          </div>

          {#if isOpen}
            <div class="detail">
              {#if detailLoading}
                <p class="detail-note">Loading transition history…</p>
              {:else if detailError}
                <p class="detail-err">{detailError}</p>
              {:else if selectedDetail && selectedDetail.workItem.workItemId === item.workItemId}
                <h3 class="detail-head">Transitions ({selectedDetail.transitions.length})</h3>
                {#if selectedDetail.transitions.length === 0}
                  <p class="detail-note">No transitions recorded.</p>
                {:else}
                  <ol class="transitions">
                    {#each selectedDetail.transitions as t (`${t.workItemId}-${t.version}`)}
                      <li>
                        <span class="mono">v{t.version}</span>
                        <span class="trans-flow">
                          {t.fromStatus ? workItemStatusLabel(t.fromStatus) : "Created"} → {workItemStatusLabel(t.toStatus)}
                        </span>
                        {#if t.reason}<span class="trans-reason">{t.reason}</span>{/if}
                        {#if t.actor}<span class="mono">({t.actor})</span>{/if}
                        <span class="mono trans-time">{formatInboxTimestamp(t.timestamp)}</span>
                      </li>
                    {/each}
                  </ol>
                {/if}
              {/if}
            </div>
          {/if}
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
    gap: 8px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 14px 16px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
  }
  .card-open {
    border-color: var(--cortex-line-strong);
  }
  .row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .title-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    text-align: left;
    cursor: pointer;
  }
  .title-btn:hover {
    color: var(--cortex-accent);
  }
  .badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .desc {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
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
  .run-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--cortex-accent);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    text-decoration: none;
  }
  .run-link:hover {
    text-decoration: underline;
  }
  .detail {
    margin-top: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--cortex-line);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .detail-head {
    margin: 0;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text-2);
  }
  .detail-note {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
  }
  .detail-err {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-bad);
  }
  .transitions {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .transitions li {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .trans-flow {
    font-weight: 500;
    color: var(--cortex-text);
  }
  .trans-reason {
    color: var(--cortex-text-2);
  }
  .trans-time {
    margin-left: auto;
  }
</style>
