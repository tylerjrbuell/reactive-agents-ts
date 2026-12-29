<script lang="ts">
  /**
   * Route-scoped left sidebar for `/autonomics`:
   *
   * Orca-caliber whisper-quiet nested tree:
   *   Bot Name (avatar + status dot + right-aligned tabular-nums elapsed time)
   *     Home Chat (with collapsible chevron when dynamic workers exist)
   *       o worker-slug-1   sonnet-4
   *       o worker-slug-2   qwen3:8b
   *
   * Clicking the chevron toggles collapse without navigating; clicking any
   * worker drills straight into that worker's dedicated full-height Chat.
   */
  import { goto } from "$app/navigation";
  import { onMount, untrack } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import AutonomicsSidebarWorkers from "$lib/components/autonomics/AutonomicsSidebarWorkers.svelte";
  import { AUTONOMICS_LABEL } from "$lib/activity-rail.js";
  import { summarizeLeftRail } from "$lib/bot-inbox.js";
  import {
    archiveBotWorkerApi,
    clearCompletedWorkersApi,
    DEFAULT_VISIBLE_COMPLETED_WORKERS,
    formatWorkerElapsed,
    isWorkerClearable,
    partitionVisibleWorkers,
    reconcileWorkerTreeCollapse,
    type BotWorkerRecord,
  } from "$lib/bot-workers.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { unreadBotReports, unreadChipLabel, unreadForBot } from "$lib/stores/bot-report-notifications.js";
  import { requestedBotRightTab } from "$lib/stores/inspector-host.js";
  import { toast } from "$lib/stores/toast-store.js";

  interface Props {
    selectedAgentId?: string | null;
    selectedWorkerId?: string | null;
    onSelect?: (agentId: string, workerId?: string | null) => void;
  }

  let { selectedAgentId = null, selectedWorkerId = null, onSelect }: Props = $props();

  let query = $state("");
  let collapsedByBot = $state<Record<string, boolean>>({});
  let expandedOlderByBot = $state<Record<string, boolean>>({});
  let seenWorkerIdsByBot = $state<Record<string, readonly string[]>>({});
  let busyWorkerId = $state<string | null>(null);
  let clearingBotId = $state<string | null>(null);
  const auto = $derived($autonomicsStore);
  const inbox = $derived($botInboxStore);
  const rail = $derived(summarizeLeftRail(inbox.projection));

  const mergedRows = $derived.by(() => {
    const inboxById = new Map(rail.bots.map((b) => [b.agentId, b]));
    const rows: Array<{
      id: string;
      name: string;
      configured: boolean;
      role: "specialist" | "orchestrator";
      status: "active" | "paused" | "external";
      processRunning: boolean;
      attentionCount: number;
      pendingWaitCount: number;
      activeCount: number;
      workItemCount: number;
      lastTs: number | null;
      workers: readonly BotWorkerRecord[];
    }> = [];
    const seen = new Set<string>();

    for (const item of auto.items) {
      seen.add(item.id);
      const live = inboxById.get(item.id);
      rows.push({
        id: item.id,
        name: item.name || item.id,
        configured: item.configured,
        role: item.role === "orchestrator" ? "orchestrator" : "specialist",
        status: item.status,
        processRunning: item.processRunning,
        attentionCount: live?.attentionCount ?? item.summary.pendingGateCount + item.summary.needsYouCount,
        pendingWaitCount: live?.pendingWaitCount ?? item.summary.pendingWaitCount,
        activeCount: live?.activeCount ?? item.summary.activeCount,
        workItemCount: live?.workItemCount ?? item.summary.workItemCount,
        lastTs: item.lastRunAt ?? item.updatedAt ?? item.summary.lastUpdatedAt ?? item.createdAt,
        workers: item.workers ?? [],
      });
    }

    for (const bot of rail.bots) {
      if (seen.has(bot.agentId)) continue;
      rows.push({
        id: bot.agentId,
        name: bot.agentId,
        configured: false,
        role: "specialist",
        status: "external",
        processRunning: false,
        attentionCount: bot.attentionCount,
        pendingWaitCount: bot.pendingWaitCount,
        activeCount: bot.activeCount,
        workItemCount: bot.workItemCount,
        lastTs: bot.lastUpdatedAt,
        workers: [],
      });
    }

    return rows;
  });

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return mergedRows;
    return mergedRows.filter(
      (b) =>
        b.id.toLowerCase().includes(q) ||
        b.name.toLowerCase().includes(q) ||
        b.workers.some((w) => w.slug.toLowerCase().includes(q) || w.name.toLowerCase().includes(q)),
    );
  });

  function initialsOf(name: string): string {
    return (
      name
        .split(/[\s_-]+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((p) => p[0]?.toUpperCase() ?? "")
        .join("") || "B"
    );
  }

  function isCollapsed(botId: string): boolean {
    return collapsedByBot[botId] === true;
  }

  function toggleWorkersCollapse(event: MouseEvent, botId: string): void {
    event.preventDefault();
    event.stopPropagation();
    collapsedByBot = {
      ...collapsedByBot,
      [botId]: !isCollapsed(botId),
    };
  }

  function openBotSettings(event: MouseEvent, botId: string): void {
    event.preventDefault();
    event.stopPropagation();
    requestedBotRightTab.set("settings");
    botInboxStore.setInspectorOpen(true);
    onSelect?.(botId, null);
    void goto(`/autonomics?agentId=${encodeURIComponent(botId)}&tab=settings`);
  }

  function toggleShowOlder(event: MouseEvent, botId: string): void {
    event.preventDefault();
    event.stopPropagation();
    expandedOlderByBot = {
      ...expandedOlderByBot,
      [botId]: expandedOlderByBot[botId] !== true,
    };
  }

  async function handleArchiveWorker(
    event: MouseEvent,
    botId: string,
    worker: BotWorkerRecord,
  ): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (busyWorkerId || !isWorkerClearable(worker)) return;
    busyWorkerId = worker.id;
    const res = await archiveBotWorkerApi(botId, worker.id);
    busyWorkerId = null;
    if (!res.ok) {
      toast.error("Could not archive worker", res.error);
      return;
    }
    const wasSelected =
      selectedAgentId === botId &&
      (selectedWorkerId === worker.id || selectedWorkerId === worker.slug);
    if (wasSelected) {
      onSelect?.(botId, null);
      void goto(`/autonomics?agentId=${encodeURIComponent(botId)}`);
    }
    await autonomicsStore.refresh();
  }

  async function handleClearCompleted(event: MouseEvent, botId: string): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (clearingBotId) return;
    clearingBotId = botId;
    const res = await clearCompletedWorkersApi(botId);
    clearingBotId = null;
    if (!res.ok) {
      toast.error("Could not clear workers", res.error);
      return;
    }
    const clearedSet = new Set(res.data.clearedIds);
    const activeBot = mergedRows.find((b) => b.id === botId);
    const selectedWorker = activeBot?.workers.find(
      (w) => w.id === selectedWorkerId || w.slug === selectedWorkerId,
    );
    if (selectedAgentId === botId && selectedWorker && clearedSet.has(selectedWorker.id)) {
      onSelect?.(botId, null);
      void goto(`/autonomics?agentId=${encodeURIComponent(botId)}`);
    }
    if (res.data.clearedCount > 0) {
      toast.success(
        `Cleared ${res.data.clearedCount} ${res.data.clearedCount === 1 ? "worker" : "workers"}`,
      );
    }
    await autonomicsStore.refresh();
  }

  // Auto-expand a Bot's worker tree whenever a new worker spawns or goes active,
  // while preserving explicit user collapse toggles for already-seen workers.
  $effect(() => {
    const bots = mergedRows.map((b) => ({ id: b.id, workers: b.workers }));
    untrack(() => {
      const next = reconcileWorkerTreeCollapse({
        collapsedByBot,
        seenWorkerIdsByBot,
        bots,
      });
      if (next.changed) {
        collapsedByBot = next.collapsedByBot;
        seenWorkerIdsByBot = next.seenWorkerIdsByBot;
      }
    });
  });

  onMount(() => {
    void autonomicsStore.ensureLoaded();
    void botInboxStore.ensureLoaded();
  });
</script>

<aside
  class="relative z-10 flex h-full flex-col border-r border-[color:var(--cortex-line)] bg-[var(--cortex-canvas)]"
  aria-label={AUTONOMICS_LABEL}
  data-testid="autonomics-sidebar"
>
  <div class="flex flex-shrink-0 items-center justify-between gap-2 py-3 pl-4 pr-2">
    <div class="flex min-w-0 items-center gap-2">
      <h2 class="m-0 text-[13px] font-semibold text-[var(--cortex-text)]">{AUTONOMICS_LABEL}</h2>
      {#if mergedRows.length > 0}
        <span class="text-[11px] tabular-nums text-[var(--cortex-text-3)]">{mergedRows.length}</span>
      {/if}
    </div>
    <IconButton
      icon="plus"
      label="New autonomic"
      size="sm"
      onclick={() => autonomicsStore.openCreate()}
      data-testid="sidebar-new-autonomic-btn"
    />
  </div>

  {#if mergedRows.length > 0}
    <div class="relative mx-3 mb-2 flex-shrink-0">
      <span class="pointer-events-none absolute left-2.5 top-[9px] text-[var(--cortex-text-3)]">
        <Icon name="search" size="sm" />
      </span>
      <input
        type="search"
        class="cx-control h-8 bg-[var(--cortex-surface-1)]"
        style="padding-left: 30px"
        placeholder="Filter {AUTONOMICS_LABEL.toLowerCase()}"
        aria-label="Filter {AUTONOMICS_LABEL.toLowerCase()}"
        bind:value={query}
      />
    </div>
  {/if}

  <div class="flex-1 overflow-y-auto px-2 pb-3">
    {#if (auto.loading || inbox.loading) && mergedRows.length === 0}
      <p class="px-2 py-3 text-[12px] text-[var(--cortex-text-3)]">Loading {AUTONOMICS_LABEL.toLowerCase()}…</p>
    {:else if mergedRows.length === 0}
      <div class="flex flex-col items-start gap-2 px-2 py-3 text-[12px] leading-relaxed text-[var(--cortex-text-3)]">
        <p class="m-0">No registered {AUTONOMICS_LABEL.toLowerCase()} yet.</p>
        <Button size="sm" variant="primary" icon="plus" onclick={() => autonomicsStore.openCreate()}>
          New autonomic
        </Button>
      </div>
    {:else if filtered.length === 0}
      <p class="px-2 py-3 text-[12px] text-[var(--cortex-text-3)]">No match for “{query.trim()}”.</p>
    {:else}
      <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
        {#each filtered as bot (bot.id)}
          {@const isSelectedBot = selectedAgentId === bot.id}
          {@const isHomeActive = isSelectedBot && !selectedWorkerId}
          {@const hasWorkers = bot.workers.length > 0}
          {@const runningWorkers = bot.workers.filter((w) => w.status === "running").length}
          {@const showAllOlder = expandedOlderByBot[bot.id] === true}
          {@const partitioned = partitionVisibleWorkers(bot.workers, {
            maxCompleted: DEFAULT_VISIBLE_COMPLETED_WORKERS,
            showAll: showAllOlder,
          })}
          {@const collapsed = isCollapsed(bot.id)}
          {@const elapsed = formatWorkerElapsed(bot.lastTs)}
          {@const unread = unreadForBot($unreadBotReports, bot.id)}
          <li class="bot-tree-group" data-testid="sidebar-bot-group-{bot.id}">
            <div
              class="daemon-row-wrap"
              class:active={isHomeActive && !bot.configured}
              class:paused={bot.status === "paused"}
            >
              <a
                class="daemon-row"
                href="/autonomics?agentId={encodeURIComponent(bot.id)}&tab=settings"
                data-testid="sidebar-bot-row-{bot.id}"
                use:tooltip={bot.name !== bot.id ? `${bot.name} (${bot.id})` : bot.id}
                onclick={(e) => openBotSettings(e, bot.id)}
              >
                <span class="bot-avatar" aria-hidden="true">
                  {initialsOf(bot.name)}
                  <span
                    class="avatar-dot"
                    class:dot-warn={bot.attentionCount > 0}
                    class:dot-running={bot.attentionCount === 0 && (bot.processRunning || bot.activeCount > 0)}
                    class:dot-active={bot.attentionCount === 0 && !bot.processRunning && bot.activeCount === 0 && bot.status === "active"}
                  ></span>
                </span>
                <span class="daemon-name">{bot.name || bot.id}</span>
                {#if bot.role === "orchestrator"}
                  <span class="orch-tag" use:tooltip={"Fleet Orchestrator"}>
                    <Icon name="agents" size="sm" />
                  </span>
                {/if}
                {#if unread}
                  <span
                    class="daemon-unread inline-flex shrink-0 items-center"
                    data-testid="sidebar-bot-unread-{bot.id}"
                    use:tooltip={`${unreadChipLabel(unread)}${unread.last.name ? ` · ${unread.last.name}` : ""}`}
                  >
                    <Badge tone={unread.last.status === "failed" ? "bad" : "accent"}>{unread.count}</Badge>
                  </span>
                {/if}
                {#if bot.attentionCount > 0}
                  <Badge tone="warn">{bot.attentionCount}</Badge>
                {:else if bot.status === "paused"}
                  <span class="daemon-meta">paused</span>
                {:else if elapsed}
                  <span class="daemon-meta">{elapsed}</span>
                {/if}
              </a>
              <button
                type="button"
                class="daemon-settings-btn"
                aria-label="Open settings for {bot.name || bot.id}"
                data-testid="sidebar-bot-settings-{bot.id}"
                use:tooltip={"Settings"}
                onclick={(e) => openBotSettings(e, bot.id)}
              >
                <Icon name="settings" size="sm" />
              </button>
            </div>

            {#if bot.configured}
              <div class="tree-children">
                <div class="home-row-wrap" class:active={isHomeActive}>
                  {#if hasWorkers}
                    <button
                      type="button"
                      class="tree-chevron"
                      aria-label={collapsed ? `Expand ${bot.name} workers` : `Collapse ${bot.name} workers`}
                      aria-expanded={!collapsed}
                      data-testid="sidebar-worker-toggle-{bot.id}"
                      onclick={(e) => toggleWorkersCollapse(e, bot.id)}
                    >
                      <Icon name={collapsed ? "chevron" : "down"} size="sm" />
                    </button>
                  {:else}
                    <span class="tree-chevron-spacer" aria-hidden="true"></span>
                  {/if}
                  <a
                    class="home-chat-link"
                    href="/autonomics?agentId={encodeURIComponent(bot.id)}"
                    data-testid="sidebar-home-chat-{bot.id}"
                    onclick={() => onSelect?.(bot.id, null)}
                  >
                    <span class="home-chat-icon" aria-hidden="true">
                      <Icon name="chat" size="sm" />
                    </span>
                    <span class="home-chat-label">Home Chat</span>
                    {#if hasWorkers}
                      {#if collapsed && runningWorkers > 0}
                        <span
                          class="worker-count worker-count-live"
                          data-testid="sidebar-worker-live-badge-{bot.id}"
                          use:tooltip={`${runningWorkers} running of ${bot.workers.length} workers`}
                        >
                          <span class="worker-dot w-running" aria-hidden="true"></span>
                          {runningWorkers}
                        </span>
                      {:else}
                        <span class="worker-count">{bot.workers.length}</span>
                      {/if}
                    {/if}
                  </a>
                  {#if hasWorkers && !collapsed && partitioned.clearableCount > 0}
                    <button
                      type="button"
                      class="clear-completed-btn"
                      disabled={clearingBotId === bot.id}
                      aria-label={`Clear ${partitioned.clearableCount} completed workers for ${bot.name}`}
                      data-testid="sidebar-clear-completed-{bot.id}"
                      use:tooltip={`Clear ${partitioned.clearableCount} non-running ${partitioned.clearableCount === 1 ? "worker" : "workers"}`}
                      onclick={(e) => void handleClearCompleted(e, bot.id)}
                    >
                      Clear
                    </button>
                  {/if}
                </div>

                {#if hasWorkers && !collapsed}
                  <AutonomicsSidebarWorkers
                    botId={bot.id}
                    {isSelectedBot}
                    {selectedWorkerId}
                    visibleWorkers={partitioned.visible}
                    hiddenCount={partitioned.hiddenCount}
                    completedCount={partitioned.completedCount}
                    {showAllOlder}
                    {busyWorkerId}
                    onSelectWorker={(bId, wId) => onSelect?.(bId, wId)}
                    onArchiveWorker={(e, bId, w) => void handleArchiveWorker(e, bId, w)}
                    onToggleShowOlder={toggleShowOlder}
                  />
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</aside>

<style>
  .bot-tree-group {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .daemon-row-wrap {
    display: flex;
    align-items: center;
    gap: 2px;
    border-radius: var(--cortex-r-ctl);
    transition: background var(--cortex-d-fast) ease;
  }
  .daemon-row-wrap.paused {
    opacity: 0.72;
  }
  .daemon-row-wrap:hover {
    background: var(--cortex-surface-2);
  }
  .daemon-row-wrap.active {
    background: var(--cortex-accent-tint);
    box-shadow: inset 2px 0 0 var(--cortex-accent);
  }
  .daemon-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
    padding: 5px 4px 5px 8px;
    border-radius: var(--cortex-r-ctl);
    color: var(--cortex-text);
    text-decoration: none;
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    transition: color var(--cortex-d-fast) ease;
  }
  .daemon-settings-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    margin-right: 3px;
    padding: 0;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-3);
    cursor: pointer;
    flex-shrink: 0;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .daemon-settings-btn:hover {
    background: var(--cortex-surface-3, var(--cortex-line));
    color: var(--cortex-text);
  }
  .daemon-row:focus-visible,
  .daemon-settings-btn:focus-visible,
  .home-chat-link:focus-visible,
  .tree-chevron:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .bot-avatar {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 5px;
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
    font-size: 11px;
    font-weight: 600;
    color: var(--cortex-text-2);
    flex-shrink: 0;
  }
  .avatar-dot {
    position: absolute;
    right: -2px;
    bottom: -2px;
    width: 7px;
    height: 7px;
    border-radius: 999px;
    border: 1.5px solid var(--cortex-canvas);
    background: var(--cortex-text-3);
  }
  .avatar-dot.dot-active {
    background: var(--cortex-ok);
  }
  .avatar-dot.dot-running {
    background: var(--cortex-accent);
  }
  .avatar-dot.dot-warn {
    background: var(--cortex-warn);
  }
  .daemon-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .daemon-meta {
    flex-shrink: 0;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .orch-tag {
    display: inline-flex;
    align-items: center;
    color: var(--cortex-accent);
    flex-shrink: 0;
  }
  .daemon-unread {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .tree-children {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding-left: 10px;
  }
  .home-row-wrap {
    display: flex;
    align-items: center;
    gap: 2px;
    border-radius: var(--cortex-r-ctl);
    transition: background var(--cortex-d-fast) ease;
  }
  .home-row-wrap:hover {
    background: var(--cortex-surface-2);
  }
  .home-row-wrap.active {
    background: var(--cortex-accent-tint);
    box-shadow: inset 2px 0 0 var(--cortex-accent);
  }
  .tree-chevron {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-3);
    cursor: pointer;
    flex-shrink: 0;
  }
  .tree-chevron:hover {
    color: var(--cortex-text);
  }
  .tree-chevron-spacer {
    width: 20px;
    flex-shrink: 0;
  }
  .home-chat-link {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    padding: 4px 8px 4px 2px;
    color: var(--cortex-text-2);
    text-decoration: none;
    font-size: var(--cortex-t-xs);
  }
  .home-row-wrap.active .home-chat-link {
    color: var(--cortex-text);
    font-weight: 500;
  }
  .home-chat-icon {
    display: inline-flex;
    align-items: center;
    color: var(--cortex-text-3);
    flex-shrink: 0;
  }
  .home-chat-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .worker-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
    flex-shrink: 0;
  }
  .worker-count-live {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0 5px;
    height: 16px;
    border-radius: 999px;
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
  }
  .clear-completed-btn {
    flex-shrink: 0;
    margin-right: 4px;
    padding: 1px 6px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-3);
    font-size: 11px;
    line-height: 1.4;
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .clear-completed-btn:hover:not(:disabled) {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .clear-completed-btn:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .worker-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--cortex-text-3);
  }
  .worker-dot.w-running {
    background: var(--cortex-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--cortex-accent) 28%, transparent);
    animation: worker-pulse 1.8s ease-in-out infinite;
  }
  @keyframes worker-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.55; transform: scale(0.86); }
  }
  @media (prefers-reduced-motion: reduce) {
    .daemon-row-wrap,
    .daemon-row,
    .daemon-settings-btn,
    .home-row-wrap {
      transition: none;
    }
    .worker-dot.w-running {
      animation: none;
    }
  }
</style>
