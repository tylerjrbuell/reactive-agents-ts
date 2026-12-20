<script lang="ts">
  /**
   * Dedicated `/autonomics` view listing registered persistent bot (`BotHome`)
   * manifests and their C1 `RunLedger` threads/status.
   */
  import { onMount } from "svelte";
  import { page } from "$app/stores";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import PageHeader from "$lib/components/kit/PageHeader.svelte";
  import { AUTONOMICS_LABEL, AUTONOMIC_SINGULAR } from "$lib/activity-rail.js";
  import {
    formatInboxTimestamp,
    summarizeLeftRail,
    workItemStatusLabel,
    workItemStatusTone,
  } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  const inbox = $derived($botInboxStore);
  const rail = $derived(summarizeLeftRail(inbox.projection));
  const selectedAgentId = $derived($page.url.searchParams.get("agentId")?.trim() || null);
  const visibleBots = $derived(
    selectedAgentId ? rail.bots.filter((b) => b.agentId === selectedAgentId) : rail.bots,
  );
  const agentItems = $derived.by(() => {
    const items = inbox.projection?.workItems ?? [];
    if (!selectedAgentId) return [];
    return items.filter((i) => i.agentId === selectedAgentId);
  });

  onMount(() => {
    void botInboxStore.ensureLoaded();
  });
</script>

<div class="daemons-page" data-testid="autonomics-page">
  <PageHeader
    title={selectedAgentId ? selectedAgentId : AUTONOMICS_LABEL}
    description="Persistent agents and their RunLedger threads."
  >
    {#snippet actions()}
      {#if selectedAgentId}
        <Button size="sm" variant="ghost" href="/autonomics">All {AUTONOMICS_LABEL.toLowerCase()}</Button>
        <Button size="sm" variant="primary" icon="inbox" href="/inbox?agentId={encodeURIComponent(selectedAgentId)}">
          Open in Inbox
        </Button>
      {:else}
        <Button size="sm" variant="ghost" icon="retry" disabled={inbox.loading} onclick={() => void botInboxStore.refresh()}>
          {inbox.loading ? "Refreshing…" : "Refresh"}
        </Button>
        <Button size="sm" variant="primary" icon="plus" href="/lab">New in Lab</Button>
      {/if}
    {/snippet}
  </PageHeader>

  <div class="daemons-scroll">
    {#if inbox.error}
      <div class="err-banner" role="alert">
        <Icon name="alert" size="sm" />
        <span>{inbox.error}</span>
      </div>
    {/if}

    {#if inbox.loading && !inbox.projection}
      <p class="muted-copy">Loading registered {AUTONOMICS_LABEL.toLowerCase()}…</p>
    {:else if visibleBots.length === 0}
      <EmptyState
        icon="daemon"
        title={selectedAgentId ? `${selectedAgentId} not found` : `No ${AUTONOMICS_LABEL.toLowerCase()} registered yet`}
        description={selectedAgentId
          ? `This ${AUTONOMIC_SINGULAR.toLowerCase()} has no recorded RunLedger entries yet.`
          : "Persistent BotHome agents appear here once they write to runs.db. Configure an agent in Lab or start a chat."}
      >
        {#snippet actions()}
          <div class="empty-actions">
            <Button size="sm" variant="primary" icon="lab" href="/lab">Open Lab</Button>
            <Button size="sm" variant="ghost" icon="chat" href="/chat">Start a chat</Button>
          </div>
        {/snippet}
      </EmptyState>
    {:else if selectedAgentId}
      <section class="thread-section" aria-label="Threads">
        <div class="sec-head">
          <h2 class="sec-title">Threads</h2>
          <span class="sec-count">{agentItems.length}</span>
        </div>
        {#if agentItems.length === 0}
          <p class="muted-copy">No work items recorded for {selectedAgentId} yet.</p>
        {:else}
          <ul class="thread-list">
            {#each agentItems as item (item.workItemId)}
              <li>
                <a class="thread-row" href="/inbox?agentId={encodeURIComponent(item.agentId)}">
                  <div class="thread-top">
                    <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                    <span class="thread-time">{formatInboxTimestamp(item.updatedAt)}</span>
                  </div>
                  <p class="thread-title">{item.title}</p>
                  {#if item.description}
                    <p class="thread-desc">{item.description}</p>
                  {/if}
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {:else}
      <div class="daemon-grid">
        {#each visibleBots as bot (bot.agentId)}
          <a class="daemon-card" href="/autonomics?agentId={encodeURIComponent(bot.agentId)}">
            <div class="card-head">
              <div class="card-id">
                <Icon name="daemon" size="sm" />
                <span class="card-name">{bot.agentId}</span>
              </div>
              {#if bot.attentionCount > 0}
                <Badge tone="warn">{bot.attentionCount} pending</Badge>
              {:else if bot.activeCount > 0}
                <Badge tone="accent">{bot.activeCount} active</Badge>
              {:else}
                <Badge tone="neutral">idle</Badge>
              {/if}
            </div>
            <div class="card-meta">
              <span>{bot.workItemCount} {bot.workItemCount === 1 ? "thread" : "threads"}</span>
              {#if bot.lastUpdatedAt !== null}
                <span>Updated {formatInboxTimestamp(bot.lastUpdatedAt)}</span>
              {/if}
            </div>
          </a>
        {/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .daemons-page {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--cortex-canvas);
    color: var(--cortex-text);
  }
  .daemons-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 24px 32px;
  }
  .err-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    margin-bottom: 14px;
    border: 1px solid var(--cortex-bad);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-xs);
  }
  .muted-copy {
    margin: 0;
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text-3);
  }
  .empty-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .daemon-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 12px;
  }
  .daemon-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card, 10px);
    background: var(--cortex-surface-1);
    color: inherit;
    text-decoration: none;
    transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .daemon-card:hover {
    border-color: var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .card-id {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .card-name {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .thread-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 820px;
  }
  .sec-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .sec-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
  }
  .sec-count {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
  }
  .thread-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .thread-row {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    color: inherit;
    text-decoration: none;
  }
  .thread-row:hover {
    border-color: var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .thread-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .thread-time {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .thread-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 500;
  }
  .thread-desc {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
</style>
