<script lang="ts">
  /**
   * Dedicated `/autonomics` view for creating, configuring, launching, and
   * monitoring persistent `BotHome` autonomics merged with `RunLedger`
   * threads, decision gates, and durable waits.
   */
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/stores";
  import CortexDeskShell from "$lib/components/CortexDeskShell.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import PageHeader from "$lib/components/kit/PageHeader.svelte";
  import Tabs from "$lib/components/kit/Tabs.svelte";
  import GateAnswerActions from "$lib/components/bot-inbox/GateAnswerActions.svelte";
  import CreateAutonomicModal from "$lib/components/autonomics/CreateAutonomicModal.svelte";
  import TriggerBuilder from "$lib/components/autonomics/TriggerBuilder.svelte";
  import TriggersPanel from "$lib/components/autonomics/TriggersPanel.svelte";
  import { AUTONOMICS_LABEL, AUTONOMIC_SINGULAR } from "$lib/activity-rail.js";
  import { tabId, tabPanelId } from "$lib/tablist.js";
  import {
    autonomicStatusBadge,
    formatTriggerSummary,
    postureLabel,
    type AutonomicEntry,
  } from "$lib/autonomics.js";
  import {
    formatInboxTimestamp,
    formatWaitDeadline,
    gateKindLabel,
    summarizeLeftRail,
    waitStatusLabel,
    waitStatusTone,
    workItemStatusLabel,
    workItemStatusTone,
  } from "$lib/bot-inbox.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";

  const auto = $derived($autonomicsStore);
  const inbox = $derived($botInboxStore);
  const trig = $derived($triggersStore);
  const rail = $derived(summarizeLeftRail(inbox.projection));
  const selectedAgentId = $derived($page.url.searchParams.get("agentId")?.trim() || null);

  let activeTab = $state<"autonomics" | "triggers">("autonomics");
  let actionNotice = $state<{ tone: "ok" | "bad"; text: string } | null>(null);
  let confirmingDeleteId = $state<string | null>(null);

  const mergedEntries = $derived.by((): readonly AutonomicEntry[] => {
    const out: AutonomicEntry[] = [...auto.items];
    const seen = new Set(out.map((e) => e.id));
    for (const bot of rail.bots) {
      if (seen.has(bot.agentId)) continue;
      out.push({
        id: bot.agentId,
        name: bot.agentId,
        configured: false,
        status: "external",
        manifest: null,
        policySummary: null,
        provider: null,
        model: null,
        systemPrompt: null,
        prompt: null,
        trigger: null,
        schedule: null,
        processRunning: false,
        lastFiredAt: null,
        lastRunAt: bot.lastUpdatedAt,
        runCount: 0,
        createdAt: null,
        updatedAt: bot.lastUpdatedAt,
        summary: {
          workItemCount: bot.workItemCount,
          pendingGateCount: 0,
          pendingWaitCount: bot.pendingWaitCount,
          activeCount: bot.activeCount,
          needsYouCount: bot.attentionCount,
          lastStimulusAt: null,
          lastStimulusOutcome: null,
          lastUpdatedAt: bot.lastUpdatedAt,
        },
      });
    }
    return out;
  });

  const visibleEntries = $derived(
    selectedAgentId ? mergedEntries.filter((e) => e.id === selectedAgentId) : mergedEntries,
  );
  const selectedEntry = $derived(selectedAgentId ? (visibleEntries[0] ?? null) : null);
  const configuredAutonomics = $derived(
    mergedEntries.filter((e) => e.configured).map((e) => ({ id: e.id, name: e.name })),
  );
  const autonomicNamesMap = $derived(
    Object.fromEntries(mergedEntries.map((e) => [e.id, e.name || e.id])),
  );
  const scopedTriggers = $derived(
    selectedAgentId ? trig.items.filter((t) => t.autonomicId === selectedAgentId) : trig.items,
  );
  const scopedFirings = $derived(
    selectedAgentId ? trig.firings.filter((f) => f.autonomicId === selectedAgentId) : trig.firings,
  );
  const overviewTabs = $derived([
    { id: "autonomics", label: AUTONOMICS_LABEL, count: mergedEntries.length },
    { id: "triggers", label: "Triggers", count: trig.items.length },
  ]);

  const workItemAgentById = $derived.by(() => {
    const map = new Map<string, string>();
    for (const item of inbox.projection?.workItems ?? []) {
      map.set(item.workItemId, item.agentId);
    }
    return map;
  });
  const workItemVersions = $derived.by(() => {
    const map: Record<string, number> = {};
    for (const item of inbox.projection?.workItems ?? []) {
      map[item.workItemId] = item.version;
    }
    return map;
  });
  const agentItems = $derived.by(() => {
    const items = inbox.projection?.workItems ?? [];
    if (!selectedAgentId) return [];
    return items.filter((i) => i.agentId === selectedAgentId);
  });
  const visiblePendingWaits = $derived.by(() => {
    const waits = (inbox.projection?.waits ?? []).filter((w) => w.status === "pending");
    if (!selectedAgentId) return waits;
    return waits.filter((w) => (w.workItemId ? workItemAgentById.get(w.workItemId) === selectedAgentId : false));
  });
  const visiblePendingGates = $derived.by(() => {
    const gates = (inbox.projection?.decisionGates ?? []).filter((g) => g.status === "pending");
    if (!selectedAgentId) return gates;
    return gates.filter((g) => workItemAgentById.get(g.workItemId) === selectedAgentId);
  });

  function refreshAll(): void {
    void autonomicsStore.refresh();
    void botInboxStore.refresh();
    void triggersStore.load();
  }

  async function handleTogglePause(entry: AutonomicEntry): Promise<void> {
    actionNotice = null;
    const enable = entry.status === "paused";
    const res = await autonomicsStore.update(entry.id, { enabled: enable });
    if (!res.ok) {
      actionNotice = { tone: "bad", text: res.error };
      return;
    }
    actionNotice = {
      tone: "ok",
      text: enable ? `${entry.id} enabled.` : `${entry.id} paused.`,
    };
  }

  async function handleRunNow(entry: AutonomicEntry): Promise<void> {
    actionNotice = null;
    const res = await autonomicsStore.runNow(entry.id);
    if (!res.ok) {
      actionNotice = { tone: "bad", text: res.error };
      return;
    }
    actionNotice = { tone: "ok", text: `Started run ${res.data.runId} for ${entry.id}.` };
    void botInboxStore.refresh();
  }

  async function handleDelete(entry: AutonomicEntry): Promise<void> {
    actionNotice = null;
    const res = await autonomicsStore.remove(entry.id);
    confirmingDeleteId = null;
    if (!res.ok) {
      actionNotice = { tone: "bad", text: res.error };
      return;
    }
    actionNotice = { tone: "ok", text: `Deleted ${entry.id}.` };
    if (selectedAgentId === entry.id) {
      await goto("/autonomics");
    }
    void botInboxStore.refresh();
  }

  onMount(() => {
    void autonomicsStore.ensureLoaded();
    void botInboxStore.ensureLoaded();
    void triggersStore.load();
  });
</script>

<svelte:head>
  <title>Autonomics · Cortex</title>
</svelte:head>

<CortexDeskShell>
<div class="daemons-page" data-testid="autonomics-page">
  <PageHeader
    title={selectedAgentId ? selectedAgentId : AUTONOMICS_LABEL}
    description={selectedEntry?.description || "Persistent autonomous agents with schedules, triggers, WorkItems, DecisionGates, and durable waits."}
  >
    {#snippet actions()}
      {#if selectedAgentId}
        <Button size="sm" variant="ghost" href="/autonomics">All {AUTONOMICS_LABEL.toLowerCase()}</Button>
        {#if selectedEntry?.configured}
          <Button
            size="sm"
            variant="default"
            icon="play"
            disabled={Boolean(auto.busyById[selectedEntry.id])}
            onclick={() => void handleRunNow(selectedEntry)}
          >
            Run now
          </Button>
          <Button
            size="sm"
            variant="default"
            icon={selectedEntry.status === "paused" ? "play" : "pause"}
            disabled={Boolean(auto.busyById[selectedEntry.id])}
            onclick={() => void handleTogglePause(selectedEntry)}
          >
            {selectedEntry.status === "paused" ? "Enable" : "Pause"}
          </Button>
          <Button size="sm" variant="default" icon="edit" onclick={() => autonomicsStore.openEdit(selectedEntry)}>
            Edit
          </Button>
          {#if confirmingDeleteId === selectedEntry.id}
            <Button
              size="sm"
              variant="danger"
              disabled={Boolean(auto.busyById[selectedEntry.id])}
              onclick={() => void handleDelete(selectedEntry)}
            >
              Confirm delete
            </Button>
            <Button size="sm" variant="ghost" onclick={() => { confirmingDeleteId = null; }}>
              Cancel
            </Button>
          {:else}
            <Button
              size="sm"
              variant="ghost"
              icon="trash"
              onclick={() => { confirmingDeleteId = selectedEntry.id; }}
            >
              Delete
            </Button>
          {/if}
        {/if}
        <Button size="sm" variant="primary" icon="inbox" href="/inbox?agentId={encodeURIComponent(selectedAgentId)}">
          Open in Inbox
        </Button>
      {:else}
        <Button
          size="sm"
          variant="ghost"
          icon="retry"
          disabled={auto.loading || inbox.loading}
          onclick={refreshAll}
        >
          {auto.loading || inbox.loading ? "Refreshing…" : "Refresh"}
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          onclick={() => autonomicsStore.openCreate()}
          data-testid="new-autonomic-btn"
        >
          New autonomic
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  <div class="daemons-scroll">
    {#if actionNotice}
      <div class="notice-banner" class:bad={actionNotice.tone === "bad"} role="status">
        <Icon name={actionNotice.tone === "bad" ? "alert" : "check-circle"} size="sm" />
        <span>{actionNotice.text}</span>
      </div>
    {/if}

    {#if auto.error || inbox.error}
      <div class="err-banner" role="alert">
        <Icon name="alert" size="sm" />
        <span>{auto.error || inbox.error}</span>
      </div>
    {/if}

    {#if (auto.loading || inbox.loading) && mergedEntries.length === 0}
      <p class="muted-copy">Loading registered {AUTONOMICS_LABEL.toLowerCase()}…</p>
    {:else if visibleEntries.length === 0}
      <EmptyState
        icon="daemon"
        title={selectedAgentId ? `${selectedAgentId} not found` : `No ${AUTONOMICS_LABEL.toLowerCase()} registered yet`}
        description={selectedAgentId
          ? `This ${AUTONOMIC_SINGULAR.toLowerCase()} has no saved manifest or recorded RunLedger entries yet.`
          : "Create an autonomous agent with a policy posture and trigger rule. Gateway runs its schedules, triggers, and delivery underneath."}
      >
        {#snippet actions()}
          <div class="empty-actions">
            <Button
              size="sm"
              variant="primary"
              icon="plus"
              onclick={() => autonomicsStore.openCreate()}
              data-testid="empty-new-autonomic-btn"
            >
              New autonomic
            </Button>
          </div>
        {/snippet}
      </EmptyState>
    {:else if selectedAgentId && selectedEntry}
      <div class="detail-stack">
        {#if selectedEntry.configured}
          <section class="config-strip" aria-label="Configuration">
            <div class="config-cell">
              <span class="config-label">Status</span>
              <Badge tone={autonomicStatusBadge(selectedEntry).tone}>
                {autonomicStatusBadge(selectedEntry).label}
              </Badge>
            </div>
            <div class="config-cell">
              <span class="config-label">Trigger</span>
              <span class="config-val">{formatTriggerSummary(selectedEntry.trigger, selectedEntry.schedule)}</span>
            </div>
            <div class="config-cell">
              <span class="config-label">Policy</span>
              <span class="config-val">{postureLabel(selectedEntry.policySummary, selectedEntry.toolPosture)}</span>
            </div>
            <div class="config-cell">
              <span class="config-label">Model</span>
              <span class="config-val">
                {selectedEntry.provider ?? "default"}{selectedEntry.model ? ` / ${selectedEntry.model}` : ""}
              </span>
            </div>
          </section>

          <TriggersPanel
            triggers={scopedTriggers}
            firings={scopedFirings}
            scopedAutonomicId={selectedEntry.id}
            busyById={trig.busyById}
            autonomicNames={autonomicNamesMap}
            onnotice={(n) => { actionNotice = n; }}
          />
        {/if}

        {#if visiblePendingGates.length > 0}
          <section class="thread-section" aria-label="Pending decision gates" data-testid="autonomics-gates-section">
            <div class="sec-head">
              <h2 class="sec-title">Pending decision gates</h2>
              <span class="sec-count">{visiblePendingGates.length}</span>
            </div>
            <ul class="thread-list">
              {#each visiblePendingGates as gate (gate.gateId)}
                <li class="gate-row">
                  <div class="thread-top">
                    <div class="row-badges">
                      <Badge tone="warn">{gateKindLabel(gate.kind)}</Badge>
                      <span class="thread-mono">{gate.gateId}</span>
                    </div>
                    <span class="thread-time">{formatInboxTimestamp(gate.createdAt)}</span>
                  </div>
                  <p class="thread-title">{gate.prompt}</p>
                  <GateAnswerActions {gate} workItemVersion={workItemVersions[gate.workItemId]} compact />
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if visiblePendingWaits.length > 0}
          <section class="thread-section" aria-label="Active waits" data-testid="autonomics-waits-section">
            <div class="sec-head">
              <h2 class="sec-title">Active waits</h2>
              <span class="sec-count">{visiblePendingWaits.length}</span>
            </div>
            <ul class="thread-list">
              {#each visiblePendingWaits as wait (wait.waitId)}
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

        <section class="thread-section" aria-label="Threads">
          <div class="sec-head">
            <h2 class="sec-title">Work items</h2>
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
          {/if}
        </section>
      </div>
    {:else}
      <div class="overview-stack">
        <Tabs
          items={overviewTabs}
          bind:value={activeTab}
          label="Autonomics views"
          idBase="autonomics-overview"
        />

        {#if activeTab === "triggers"}
          <div
            role="tabpanel"
            id={tabPanelId("autonomics-overview", "triggers")}
            aria-labelledby={tabId("autonomics-overview", "triggers")}
          >
            <TriggersPanel
              triggers={trig.items}
              firings={trig.firings}
              busyById={trig.busyById}
              autonomicNames={autonomicNamesMap}
              onnotice={(n) => { actionNotice = n; }}
            />
          </div>
        {:else}
        <div
          class="overview-stack"
          role="tabpanel"
          id={tabPanelId("autonomics-overview", "autonomics")}
          aria-labelledby={tabId("autonomics-overview", "autonomics")}
        >
        <div class="daemon-grid">
          {#each visibleEntries as entry (entry.id)}
            {@const badge = autonomicStatusBadge(entry)}
            {@const busy = Boolean(auto.busyById[entry.id])}
            <div class="daemon-card" data-testid="autonomic-card-{entry.id}">
              <a class="card-link" href="/autonomics?agentId={encodeURIComponent(entry.id)}">
                <div class="card-head">
                  <div class="card-id">
                    <Icon name="daemon" size="sm" />
                    <span class="card-name">{entry.name || entry.id}</span>
                  </div>
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                </div>
                <div class="card-sub">
                  <span class="thread-mono">{entry.id}</span>
                  <span class="dot-sep">·</span>
                  <span>{formatTriggerSummary(entry.trigger, entry.schedule)}</span>
                </div>
                <div class="card-meta">
                  <span>
                    {postureLabel(entry.policySummary)} · {entry.summary.workItemCount} {entry.summary.workItemCount === 1 ? "thread" : "threads"}{#if entry.summary.pendingWaitCount > 0} · {entry.summary.pendingWaitCount} {entry.summary.pendingWaitCount === 1 ? "wait" : "waits"}{/if}
                  </span>
                  {#if entry.summary.lastUpdatedAt !== null}
                    <span>{formatInboxTimestamp(entry.summary.lastUpdatedAt)}</span>
                  {/if}
                </div>
              </a>

              {#if entry.configured}
                <div class="card-actions">
                  <Button
                    size="sm"
                    variant="default"
                    icon="play"
                    disabled={busy}
                    onclick={() => void handleRunNow(entry)}
                  >
                    Run now
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={entry.status === "paused" ? "play" : "pause"}
                    disabled={busy}
                    onclick={() => void handleTogglePause(entry)}
                  >
                    {entry.status === "paused" ? "Enable" : "Pause"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="edit"
                    onclick={() => autonomicsStore.openEdit(entry)}
                  >
                    Edit
                  </Button>
                </div>
              {/if}
            </div>
          {/each}
        </div>

        {#if visiblePendingGates.length > 0}
          <section class="thread-section" aria-label="Pending decision gates" data-testid="autonomics-gates-section">
            <div class="sec-head">
              <h2 class="sec-title">Pending decision gates</h2>
              <span class="sec-count">{visiblePendingGates.length}</span>
            </div>
            <ul class="thread-list">
              {#each visiblePendingGates as gate (gate.gateId)}
                <li class="gate-row">
                  <div class="thread-top">
                    <div class="row-badges">
                      <Badge tone="warn">{gateKindLabel(gate.kind)}</Badge>
                      <span class="thread-mono">{gate.gateId}</span>
                    </div>
                    <span class="thread-time">{formatInboxTimestamp(gate.createdAt)}</span>
                  </div>
                  <p class="thread-title">{gate.prompt}</p>
                  <GateAnswerActions {gate} workItemVersion={workItemVersions[gate.workItemId]} compact />
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if visiblePendingWaits.length > 0}
          <section class="thread-section" aria-label="Active waits" data-testid="autonomics-waits-section">
            <div class="sec-head">
              <h2 class="sec-title">Active waits</h2>
              <span class="sec-count">{visiblePendingWaits.length}</span>
            </div>
            <ul class="thread-list">
              {#each visiblePendingWaits as wait (wait.waitId)}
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
        </div>
        {/if}
      </div>
    {/if}
  </div>
</div>
</CortexDeskShell>

<CreateAutonomicModal
  open={auto.createModalOpen}
  editing={auto.editingItem}
  onclose={() => autonomicsStore.closeModal()}
  onsaved={(saved) => {
    actionNotice = { tone: "ok", text: `Saved ${saved.id}.` };
    void triggersStore.load();
  }}
/>

<TriggerBuilder
  open={trig.builderOpen}
  editing={trig.editingTrigger}
  defaultAutonomicId={trig.defaultAutonomicId}
  autonomics={configuredAutonomics}
  catalog={trig.catalog}
  onclose={() => triggersStore.closeBuilder()}
  onsaved={(saved) => {
    actionNotice = { tone: "ok", text: `Saved trigger "${saved.name}".` };
  }}
/>

<style>
  .daemons-page { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--cortex-canvas); color: var(--cortex-text); }
  .daemons-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 16px 24px 32px; }
  .notice-banner, .err-banner { display: flex; align-items: center; gap: 8px; padding: 10px 12px; margin-bottom: 14px; border-radius: var(--cortex-r-ctl); font-size: var(--cortex-t-xs); }
  .notice-banner { border: 1px solid var(--cortex-line-strong); background: var(--cortex-surface-2); color: var(--cortex-text); }
  .notice-banner.bad, .err-banner { border: 1px solid var(--cortex-bad); background: var(--cortex-bad-tint); color: var(--cortex-bad); }
  .muted-copy { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
  .empty-actions { display: flex; align-items: center; gap: 8px; }
  .daemon-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
  .daemon-card { display: flex; flex-direction: column; gap: 10px; padding: 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-card, 10px); background: var(--cortex-surface-1); transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease; }
  .daemon-card:hover { border-color: var(--cortex-line-strong); }
  .card-link { display: flex; flex-direction: column; gap: 6px; color: inherit; text-decoration: none; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
  .card-id { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
  .card-name { font-size: var(--cortex-t-sm); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card-sub { display: flex; align-items: center; gap: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .dot-sep { color: var(--cortex-text-3); }
  .card-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .card-actions { display: flex; align-items: center; gap: 6px; padding-top: 8px; border-top: 1px solid var(--cortex-line); flex-wrap: wrap; }
  .config-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); max-width: 820px; }
  .config-cell { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .config-label { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .config-val { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .thread-section { display: flex; flex-direction: column; gap: 10px; max-width: 820px; }
  .sec-head { display: flex; align-items: center; gap: 8px; }
  .sec-title { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; }
  .sec-count { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); font-variant-numeric: tabular-nums; }
  .thread-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .thread-row { display: flex; flex-direction: column; gap: 5px; padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); color: inherit; text-decoration: none; }
  .thread-row:hover { border-color: var(--cortex-line-strong); background: var(--cortex-surface-2); }
  .thread-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .thread-time { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .thread-title { margin: 0; font-size: var(--cortex-t-sm); font-weight: 500; }
  .thread-desc { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .detail-stack, .overview-stack { display: flex; flex-direction: column; gap: 20px; }
  .row-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
  .thread-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .gate-row, .wait-row { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); }
  .gate-row { border-left: 3px solid var(--cortex-warn); }
  .wait-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .inline-link { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-accent); text-decoration: none; }
  .inline-link:hover { text-decoration: underline; }
</style>
