<script lang="ts">
  /**
   * Route-scoped left sidebar for `/autonomics`: shows configured `BotHome`
   * autonomics from `autonomicsStore` merged with live `botInboxStore`
   * `runs.db` counts, plus a primary `+ New autonomic` action.
   */
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import { AUTONOMICS_LABEL } from "$lib/activity-rail.js";
  import { summarizeLeftRail } from "$lib/bot-inbox.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  interface Props {
    selectedAgentId?: string | null;
    onSelect?: (agentId: string) => void;
  }

  let { selectedAgentId = null, onSelect }: Props = $props();

  let query = $state("");
  const auto = $derived($autonomicsStore);
  const inbox = $derived($botInboxStore);
  const rail = $derived(summarizeLeftRail(inbox.projection));

  const mergedRows = $derived.by(() => {
    const inboxById = new Map(rail.bots.map((b) => [b.agentId, b]));
    const rows: Array<{
      id: string;
      name: string;
      role: "specialist" | "orchestrator";
      status: "active" | "paused" | "external";
      processRunning: boolean;
      attentionCount: number;
      pendingWaitCount: number;
      activeCount: number;
      workItemCount: number;
    }> = [];
    const seen = new Set<string>();

    for (const item of auto.items) {
      seen.add(item.id);
      const live = inboxById.get(item.id);
      rows.push({
        id: item.id,
        name: item.name || item.id,
        role: item.role === "orchestrator" ? "orchestrator" : "specialist",
        status: item.status,
        processRunning: item.processRunning,
        attentionCount: live?.attentionCount ?? item.summary.pendingGateCount + item.summary.needsYouCount,
        pendingWaitCount: live?.pendingWaitCount ?? item.summary.pendingWaitCount,
        activeCount: live?.activeCount ?? item.summary.activeCount,
        workItemCount: live?.workItemCount ?? item.summary.workItemCount,
      });
    }

    for (const bot of rail.bots) {
      if (seen.has(bot.agentId)) continue;
      rows.push({
        id: bot.agentId,
        name: bot.agentId,
        role: "specialist",
        status: "external",
        processRunning: false,
        attentionCount: bot.attentionCount,
        pendingWaitCount: bot.pendingWaitCount,
        activeCount: bot.activeCount,
        workItemCount: bot.workItemCount,
      });
    }

    return rows;
  });

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return mergedRows;
    return mergedRows.filter(
      (b) => b.id.toLowerCase().includes(q) || b.name.toLowerCase().includes(q),
    );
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
      <ul class="m-0 flex list-none flex-col gap-1 p-0">
        {#each filtered as bot (bot.id)}
          {@const active = selectedAgentId === bot.id}
          <li>
            <a
              class="daemon-row"
              class:active
              class:paused={bot.status === "paused"}
              href="/autonomics?agentId={encodeURIComponent(bot.id)}"
              use:tooltip={bot.name !== bot.id ? `${bot.name} (${bot.id})` : bot.id}
              onclick={() => onSelect?.(bot.id)}
            >
              <span
                class="status-dot"
                class:dot-warn={bot.attentionCount > 0}
                class:dot-running={bot.attentionCount === 0 && (bot.processRunning || bot.activeCount > 0)}
                class:dot-active={bot.attentionCount === 0 && !bot.processRunning && bot.activeCount === 0 && bot.status === "active"}
                aria-hidden="true"
              ></span>
              <span class="daemon-name">{bot.name || bot.id}</span>
              {#if bot.role === "orchestrator"}
                <span class="orch-tag" use:tooltip={"Fleet Orchestrator"}>
                  <Icon name="agents" size="sm" />
                </span>
              {/if}
              {#if bot.attentionCount > 0}
                <Badge tone="warn">{bot.attentionCount}</Badge>
              {:else if bot.pendingWaitCount > 0}
                <span class="daemon-meta">{bot.pendingWaitCount} wait</span>
              {:else if bot.status === "paused"}
                <span class="daemon-meta">paused</span>
              {:else if bot.activeCount > 0}
                <span class="daemon-meta">{bot.activeCount} active</span>
              {:else if bot.workItemCount > 0}
                <span class="daemon-meta">{bot.workItemCount}</span>
              {/if}
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</aside>

<style>
  .daemon-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: var(--cortex-r-ctl);
    color: var(--cortex-text-2);
    text-decoration: none;
    font-size: var(--cortex-t-xs);
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .daemon-row.paused {
    opacity: 0.72;
  }
  .daemon-row:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .daemon-row.active {
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
    box-shadow: inset 2px 0 0 var(--cortex-accent);
  }
  .daemon-row:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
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
  .status-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--cortex-text-3);
  }
  .status-dot.dot-active {
    background: var(--cortex-ok);
  }
  .status-dot.dot-running {
    background: var(--cortex-accent);
  }
  .status-dot.dot-warn {
    background: var(--cortex-warn);
  }
  @media (prefers-reduced-motion: reduce) {
    .daemon-row {
      transition: none;
    }
  }
</style>
