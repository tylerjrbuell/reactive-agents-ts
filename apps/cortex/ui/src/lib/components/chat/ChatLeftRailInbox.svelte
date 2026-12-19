<script lang="ts">
  /**
   * Left-rail triage entry (`Inbox` with live pending badge) and `Bots` section
   * above ad-hoc `Chats` in the Chat sidebar. Strictly read-only, derived from
   * the shared `botInboxStore` with zero extra server endpoints.
   */
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { summarizeLeftRail } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  interface Props {
    pathname?: string;
    onNewChat: () => void;
  }

  let { pathname = "", onNewChat }: Props = $props();

  const inbox = $derived($botInboxStore);
  const rail = $derived(summarizeLeftRail(inbox.projection));
  const inboxActive = $derived(pathname.startsWith("/inbox"));

  onMount(() => {
    void botInboxStore.ensureLoaded();
  });
</script>

<div class="rail-inbox" data-testid="chat-left-rail-inbox">
  <a
    href="/inbox"
    class="inbox-row"
    aria-current={inboxActive ? "page" : undefined}
    aria-label={rail.pendingCount > 0 ? `Inbox, ${rail.pendingCount} pending` : "Inbox"}
  >
    <Icon name="inbox" size="sm" />
    <span class="inbox-label">Inbox</span>
    {#if rail.pendingCount > 0}
      <Badge tone="warn">{rail.pendingCount}</Badge>
    {/if}
  </a>

  <section class="bots-section" aria-label="Bots">
    <div class="bots-header">
      <h3 class="bots-title">Bots</h3>
      {#if rail.bots.length > 0}
        <span class="bots-count">{rail.bots.length}</span>
      {/if}
    </div>

    {#if rail.bots.length === 0}
      <p class="bots-empty">
        No active bots yet.
        <button type="button" class="bots-empty-link" onclick={onNewChat}>Start a chat</button>
      </p>
    {:else}
      <ul class="bots-list">
        {#each rail.bots as bot (bot.agentId)}
          <li>
            <a
              class="bot-row"
              href="/inbox?agentId={encodeURIComponent(bot.agentId)}"
              use:tooltip={bot.agentId}
            >
              <Icon name="agents" size="sm" />
              <span class="bot-name">{bot.agentId}</span>
              {#if bot.attentionCount > 0}
                <Badge tone="warn">{bot.attentionCount}</Badge>
              {:else if bot.activeCount > 0}
                <span class="bot-meta">{bot.activeCount} active</span>
              {:else if bot.workItemCount > 0}
                <span class="bot-meta">{bot.workItemCount}</span>
              {/if}
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</div>

<style>
  .rail-inbox {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 8px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .inbox-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: var(--cortex-r-ctl);
    color: var(--cortex-text-2);
    text-decoration: none;
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .inbox-row:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .inbox-row[aria-current="page"] {
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
    box-shadow: inset 2px 0 0 var(--cortex-accent);
  }
  .inbox-row:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .inbox-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bots-section {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .bots-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 2px 8px;
  }
  .bots-title {
    margin: 0;
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text-3);
  }
  .bots-count {
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .bots-empty {
    margin: 0;
    padding: 2px 8px 4px;
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text-3);
  }
  .bots-empty-link {
    border: 0;
    background: transparent;
    padding: 0;
    margin-left: 2px;
    font: inherit;
    color: var(--cortex-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .bots-empty-link:hover {
    color: var(--cortex-text);
  }
  .bots-empty-link:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
    border-radius: 3px;
  }
  .bots-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
    max-height: 168px;
    overflow-y: auto;
  }
  .bot-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border-radius: var(--cortex-r-ctl);
    color: var(--cortex-text-2);
    text-decoration: none;
    font-size: var(--cortex-t-xs);
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .bot-row:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .bot-row:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .bot-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--cortex-t-xs);
  }
  .bot-meta {
    flex-shrink: 0;
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  @media (prefers-reduced-motion: reduce) {
    .inbox-row,
    .bot-row {
      transition: none;
    }
  }
</style>
