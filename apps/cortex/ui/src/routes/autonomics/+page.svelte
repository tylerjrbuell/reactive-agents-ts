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
  import BotWorkspace from "$lib/components/autonomics/BotWorkspace.svelte";
  import CreateAutonomicModal from "$lib/components/autonomics/CreateAutonomicModal.svelte";
  import TriggerBuilder from "$lib/components/autonomics/TriggerBuilder.svelte";
  import TriggersPanel from "$lib/components/autonomics/TriggersPanel.svelte";
  import WebhookSecretDialog from "$lib/components/autonomics/WebhookSecretDialog.svelte";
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
  let workspaceRefreshToken = $state(0);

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
          pendingGateCount: bot.pendingGateCount,
          pendingWaitCount: bot.pendingWaitCount,
          activeCount: bot.activeCount,
          needsYouCount: bot.attentionCount,
          lastStimulusAt: bot.lastStimulusAt,
          lastStimulusOutcome: bot.lastStimulusOutcome,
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
    { id: "triggers", label: "Reflexes", count: trig.items.length },
  ]);
  const reflexCountByAutonomic = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const r of trig.items) {
      counts.set(r.autonomicId, (counts.get(r.autonomicId) ?? 0) + 1);
    }
    return counts;
  });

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
    workspaceRefreshToken += 1;
    void botInboxStore.refresh();
  }

  async function handleDelete(entry: AutonomicEntry): Promise<void> {
    actionNotice = null;
    const res = await autonomicsStore.remove(entry.id);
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
    const tabParam = $page.url.searchParams.get("tab")?.trim();
    if (tabParam === "triggers" || tabParam === "reflexes") {
      activeTab = "triggers";
    }
    const connectorParam = $page.url.searchParams.get("connector")?.trim();
    const newTriggerEvent = $page.url.searchParams.get("newTriggerEvent")?.trim();
    if (connectorParam) {
      activeTab = "triggers";
      triggersStore.openCreate(selectedAgentId ?? "", connectorParam);
    } else if (newTriggerEvent) {
      activeTab = "triggers";
      triggersStore.openCreate(selectedAgentId ?? "");
    }
  });
</script>

<svelte:head>
  <title>Autonomics · Cortex</title>
</svelte:head>

<CortexDeskShell>
<div class="daemons-page" data-testid="autonomics-page">
  {#if selectedAgentId && selectedEntry}
    <BotWorkspace
      entry={selectedEntry}
      allEntries={mergedEntries}
      triggers={scopedTriggers}
      firings={scopedFirings}
      pendingGates={visiblePendingGates}
      pendingWaits={visiblePendingWaits}
      workItems={agentItems}
      {workItemVersions}
      busy={Boolean(auto.busyById[selectedEntry.id])}
      triggersBusyById={trig.busyById}
      autonomicNames={autonomicNamesMap}
      {actionNotice}
      refreshToken={workspaceRefreshToken}
      onTogglePause={() => void handleTogglePause(selectedEntry)}
      onRunNow={() => void handleRunNow(selectedEntry)}
      onDelete={() => void handleDelete(selectedEntry)}
      onNotice={(n) => { actionNotice = n; }}
    />
  {:else}
  <PageHeader
    title={selectedAgentId ? selectedAgentId : AUTONOMICS_LABEL}
    description="Persistent autonomous agents (Autonomics) and their stimulus-driven Reflexes."
  >
    {#snippet actions()}
      {#if selectedAgentId}
        <Button size="sm" variant="ghost" icon="back" href="/autonomics">All {AUTONOMICS_LABEL.toLowerCase()}</Button>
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
          variant="default"
          icon="bolt"
          onclick={() => triggersStore.openCreate(configuredAutonomics[0]?.id ?? "")}
          data-testid="new-reflex-btn"
        >
          New reflex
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
              oneditinchat={(autonomicId) => { void goto(`/autonomics?agentId=${encodeURIComponent(autonomicId)}`); }}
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
            {@const reflexCount = reflexCountByAutonomic.get(entry.id) ?? 0}
            {@const activeWorkers = (entry.workers ?? []).filter((w) => w.status === "running" || w.status === "waiting").length}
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
                  {#if entry.description}
                    <span class="dot-sep">·</span>
                    <span>{entry.description}</span>
                  {:else}
                    <span class="dot-sep">·</span>
                    <span>{formatTriggerSummary(entry.trigger, entry.schedule)}</span>
                  {/if}
                </div>
                <div class="card-meta">
                  <span class="card-pills">
                    <span>{postureLabel(entry.policySummary, entry.toolPosture)}</span>
                    <span class="dot-sep">·</span>
                    <span class="reflex-pill" data-testid="autonomic-reflex-count-{entry.id}">
                      {reflexCount} {reflexCount === 1 ? "reflex" : "reflexes"}
                    </span>
                    {#if activeWorkers > 0}
                      <span class="dot-sep">·</span>
                      <span>{activeWorkers} {activeWorkers === 1 ? "worker" : "workers"}</span>
                    {/if}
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
                    icon="chat"
                    href="/autonomics?agentId={encodeURIComponent(entry.id)}"
                  >
                    Home Chat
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
  {/if}
</div>
</CortexDeskShell>

<CreateAutonomicModal
  open={auto.createModalOpen}
  editing={auto.editingItem}
  onclose={() => autonomicsStore.closeModal()}
  onsaved={(saved) => {
    actionNotice = { tone: "ok", text: `Saved ${saved.id}.` };
    void triggersStore.load();
    if (!selectedAgentId) {
      void goto(`/autonomics?agentId=${encodeURIComponent(saved.id)}`);
    }
  }}
/>

<TriggerBuilder
  open={trig.builderOpen}
  editing={trig.editingTrigger}
  defaultAutonomicId={trig.defaultAutonomicId}
  defaultConnectorId={trig.defaultConnectorId}
  autonomics={configuredAutonomics}
  catalog={trig.catalog}
  onclose={() => triggersStore.closeBuilder()}
  oneditinchat={(autonomicId) => { void goto(`/autonomics?agentId=${encodeURIComponent(autonomicId)}`); }}
  onsaved={(saved) => {
    actionNotice = { tone: "ok", text: `Saved reflex "${saved.name}".` };
  }}
/>

<WebhookSecretDialog />

<style>
  .daemons-page { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--cortex-canvas); color: var(--cortex-text); }
  .daemons-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px 32px 48px; }
  .notice-banner, .err-banner { display: flex; align-items: center; gap: 8px; padding: 10px 12px; margin-bottom: 14px; border-radius: var(--cortex-r-ctl); font-size: var(--cortex-t-xs); max-width: 860px; }
  .notice-banner { border: 1px solid var(--cortex-line-strong); background: var(--cortex-surface-2); color: var(--cortex-text); }
  .notice-banner.bad, .err-banner { border: 1px solid var(--cortex-bad); background: var(--cortex-bad-tint); color: var(--cortex-bad); }
  .muted-copy { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
  .empty-actions { display: flex; align-items: center; gap: 8px; }
  .daemon-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
  .daemon-card { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel); background: var(--cortex-surface-1); transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease; }
  .daemon-card:hover { border-color: var(--cortex-line-strong); }
  .card-link { display: flex; flex-direction: column; gap: 6px; color: inherit; text-decoration: none; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
  .card-id { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
  .card-name { font-size: var(--cortex-t-sm); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .card-sub { display: flex; align-items: center; gap: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .dot-sep { color: var(--cortex-text-3); }
  .card-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .card-pills { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .reflex-pill { padding: 1px 6px; border-radius: var(--cortex-r-pill); border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); font-family: var(--cortex-font-data); font-size: 11px; color: var(--cortex-text-2); }
  .card-actions { display: flex; align-items: center; gap: 6px; padding-top: 8px; border-top: 1px solid var(--cortex-line); flex-wrap: wrap; }
  .thread-section { display: flex; flex-direction: column; gap: 10px; max-width: 860px; }
  .sec-head { display: flex; align-items: center; gap: 8px; }
  .sec-title { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; }
  .sec-count { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); font-variant-numeric: tabular-nums; }
  .thread-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .thread-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .thread-time { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .thread-title { margin: 0; font-size: var(--cortex-t-sm); font-weight: 500; }
  .overview-stack { display: flex; flex-direction: column; gap: 20px; }
  .row-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
  .thread-mono { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .gate-row, .wait-row { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); }
  .gate-row { border-left: 3px solid var(--cortex-warn); }
  .wait-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .inline-link { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-accent); text-decoration: none; }
  .inline-link:hover { text-decoration: underline; }
  @media (max-width: 680px) {
    .daemons-scroll { padding: 12px 16px 32px; }
  }
</style>
