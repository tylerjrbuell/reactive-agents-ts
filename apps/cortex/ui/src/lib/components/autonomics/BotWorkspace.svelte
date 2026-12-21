<script lang="ts">
  /**
   * Dedicated Bot Workspace on `/autonomics?agentId=<id>` (Issue #470, Slice A).
   *
   * Composes the sticky `BotWorkspaceHeader` + 3 clean tabs:
   * 1. `Home Chat` (default) — 1:1 Home Chat + inline Autonomous Run Cards + inline DecisionGate cards
   * 2. `Team` — honest read-only fleet preview ready for Slice B
   * 3. `Config & Triggers` — existing 6-section Orca-caliber `BotSettingsPanel` + `TriggersPanel`
   */
  import { page } from "$app/stores";
  import { untrack } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import BotWorkspaceHeader from "$lib/components/autonomics/BotWorkspaceHeader.svelte";
  import BotHomeChatTab from "$lib/components/autonomics/BotHomeChatTab.svelte";
  import BotTeamTab from "$lib/components/autonomics/BotTeamTab.svelte";
  import BotSettingsPanel from "$lib/components/autonomics/BotSettingsPanel.svelte";
  import { tabId, tabPanelId } from "$lib/tablist.js";
  import {
    resolveBotWorkspaceTab,
    type BotWorkspaceTab,
  } from "$lib/bot-home-chat.js";
  import {
    formatInboxTimestamp,
    formatWaitDeadline,
    waitStatusLabel,
    waitStatusTone,
    workItemStatusLabel,
    workItemStatusTone,
    type BotInboxDecisionGate,
    type BotInboxWait,
    type BotInboxWorkItem,
  } from "$lib/bot-inbox.js";
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import type { TriggerFiringRecord, TriggerRecord } from "$lib/triggers.js";

  interface Props {
    entry: AutonomicEntry;
    allEntries: readonly AutonomicEntry[];
    triggers: readonly TriggerRecord[];
    firings: readonly TriggerFiringRecord[];
    pendingGates: readonly BotInboxDecisionGate[];
    pendingWaits: readonly BotInboxWait[];
    workItems: readonly BotInboxWorkItem[];
    workItemVersions: Readonly<Record<string, number>>;
    busy?: boolean;
    triggersBusyById?: Readonly<Record<string, boolean>>;
    autonomicNames?: Readonly<Record<string, string>>;
    actionNotice?: { tone: "ok" | "bad"; text: string } | null;
    refreshToken?: number;
    onTogglePause: () => void;
    onRunNow: () => void;
    onDelete: () => void;
    onNotice: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let {
    entry,
    allEntries,
    triggers,
    firings,
    pendingGates,
    pendingWaits,
    workItems,
    workItemVersions,
    busy = false,
    triggersBusyById = {},
    autonomicNames = {},
    actionNotice = null,
    refreshToken = 0,
    onTogglePause,
    onRunNow,
    onDelete,
    onNotice,
  }: Props = $props();

  let activeTab = $state<BotWorkspaceTab>(resolveBotWorkspaceTab(untrack(() => $page.url.searchParams.get("tab"))));
  let confirmingDelete = $state(false);
  let lastBotId = untrack(() => entry.id);

  // Reset to Home Chat (or explicit ?tab=) when switching to a different Bot.
  $effect(() => {
    const id = entry.id;
    const urlTab = $page.url.searchParams.get("tab");
    untrack(() => {
      if (id !== lastBotId) {
        lastBotId = id;
        confirmingDelete = false;
        activeTab = resolveBotWorkspaceTab(urlTab);
      } else if (urlTab) {
        activeTab = resolveBotWorkspaceTab(urlTab);
      }
    });
  });
</script>

<div class="bot-workspace" data-testid="bot-workspace" data-bot-id={entry.id}>
  <BotWorkspaceHeader
    {entry}
    {activeTab}
    {busy}
    pendingGateCount={pendingGates.length}
    triggerCount={triggers.length}
    onTabChange={(t) => { activeTab = t; }}
    {onTogglePause}
    {onRunNow}
  />

  {#if actionNotice}
    <div class="ws-notice-wrap">
      <div class="notice-banner" class:bad={actionNotice.tone === "bad"} role="status">
        <Icon name={actionNotice.tone === "bad" ? "alert" : "check-circle"} size="sm" />
        <span>{actionNotice.text}</span>
      </div>
    </div>
  {/if}

  {#if activeTab === "home-chat"}
    <div
      class="ws-chat-panel"
      role="tabpanel"
      id={tabPanelId("bot-workspace", "home-chat")}
      aria-labelledby={tabId("bot-workspace", "home-chat")}
    >
      <BotHomeChatTab
        {entry}
        {pendingGates}
        {workItemVersions}
        {refreshToken}
      />
    </div>
  {:else if activeTab === "team"}
    <div
      class="ws-scroll-panel"
      role="tabpanel"
      id={tabPanelId("bot-workspace", "team")}
      aria-labelledby={tabId("bot-workspace", "team")}
    >
      <BotTeamTab {entry} peers={allEntries} {onNotice} />
    </div>
  {:else}
    <div
      class="ws-scroll-panel"
      role="tabpanel"
      id={tabPanelId("bot-workspace", "config")}
      aria-labelledby={tabId("bot-workspace", "config")}
    >
      <div class="config-stack">
        {#if entry.configured}
          <BotSettingsPanel
            {entry}
            {triggers}
            {firings}
            {busy}
            {triggersBusyById}
            {autonomicNames}
            onnotice={onNotice}
          />
        {/if}

        {#if pendingWaits.length > 0}
          <section class="thread-section" aria-label="Active waits" data-testid="autonomics-waits-section">
            <div class="sec-head">
              <h2 class="sec-title">Active waits</h2>
              <span class="sec-count">{pendingWaits.length}</span>
            </div>
            <ul class="thread-list">
              {#each pendingWaits as wait (wait.waitId)}
                <li class="wait-row">
                  <div class="thread-top">
                    <div class="row-badges">
                      <Badge tone={waitStatusTone(wait.status)}>{waitStatusLabel(wait.status)}</Badge>
                      <span class="thread-mono">{wait.eventName}</span>
                    </div>
                    <span class="thread-time">{formatWaitDeadline(wait.deadlineAt)}</span>
                  </div>
                  <div class="wait-meta">
                    {#if wait.workItemId}
                      <span class="thread-mono">Work item {wait.workItemId}</span>
                    {/if}
                    {#if wait.runId}
                      <a class="inline-link" href="/run/{encodeURIComponent(wait.runId)}">Run {wait.runId}</a>
                    {/if}
                  </div>
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if workItems.length > 0}
          <section class="thread-section" aria-label="Work items">
            <div class="sec-head">
              <h2 class="sec-title">Work items</h2>
              <span class="sec-count">{workItems.length}</span>
            </div>
            <ul class="thread-list">
              {#each workItems as item (item.workItemId)}
                <li>
                  <a class="thread-row" href="/inbox?agentId={encodeURIComponent(item.agentId)}">
                    <div class="thread-top">
                      <div class="row-badges">
                        <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                        {#if item.pendingGateCount > 0}
                          <Badge tone="warn" data>{item.pendingGateCount} gate</Badge>
                        {/if}
                        <span class="thread-mono">v{item.version}</span>
                      </div>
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
          </section>
        {/if}

        {#if entry.configured}
          <section class="danger-zone" aria-label="Danger zone">
            <div class="danger-copy">
              <h2 class="sec-title">Delete autonomic</h2>
              <p class="thread-desc">Stops active schedules and removes this Bot configuration.</p>
            </div>
            <div class="danger-actions">
              {#if confirmingDelete}
                <Button size="sm" variant="danger" disabled={busy} onclick={onDelete}>
                  Confirm delete
                </Button>
                <Button size="sm" variant="ghost" onclick={() => { confirmingDelete = false; }}>
                  Cancel
                </Button>
              {:else}
                <Button size="sm" variant="ghost" icon="trash" onclick={() => { confirmingDelete = true; }}>
                  Delete
                </Button>
              {/if}
            </div>
          </section>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .bot-workspace {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
    background: var(--cortex-canvas);
    color: var(--cortex-text);
  }
  .ws-notice-wrap {
    padding: 8px 24px 0;
    flex-shrink: 0;
  }
  .notice-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-radius: var(--cortex-r-ctl);
    font-size: var(--cortex-t-xs);
    border: 1px solid var(--cortex-line-strong);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .notice-banner.bad {
    border-color: var(--cortex-bad);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
  }
  .ws-chat-panel {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .ws-scroll-panel {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
  }
  .config-stack {
    display: flex;
    flex-direction: column;
    gap: 20px;
    padding: 18px 24px 48px;
    max-width: 920px;
  }
  .thread-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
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
  .row-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .thread-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .wait-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
  }
  .wait-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .inline-link {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-accent);
    text-decoration: none;
  }
  .inline-link:hover {
    text-decoration: underline;
  }
  .danger-zone {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 16px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    flex-wrap: wrap;
  }
  .danger-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .danger-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
</style>
