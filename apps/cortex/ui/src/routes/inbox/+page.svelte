<script lang="ts">
  /**
   * Bot Inbox (`/inbox`, Train 4 Slice 5): strictly read-only projection of
   * durable `WorkItem`, `DecisionGate`, and `StimulusEvaluated` facts directly
   * from C1 RunLedger (`runs.db`) files via `GET /api/bot-inbox`.
   */
  import { onMount } from "svelte";
  import CortexDeskShell from "$lib/components/CortexDeskShell.svelte";
  import PageHeader from "$lib/components/kit/PageHeader.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import InboxSummaryStrip from "$lib/components/bot-inbox/InboxSummaryStrip.svelte";
  import DecisionGatesPanel from "$lib/components/bot-inbox/DecisionGatesPanel.svelte";
  import WorkItemsPanel from "$lib/components/bot-inbox/WorkItemsPanel.svelte";
  import StimuliPanel from "$lib/components/bot-inbox/StimuliPanel.svelte";
  import type { SelectOption } from "$lib/select.js";
  import {
    DECISION_GATE_STATUSES,
    fetchBotInbox,
    fetchWorkItemDetail,
    gateStatusLabel,
    hasActiveInboxFilters,
    isInboxEmpty,
    STIMULUS_OUTCOMES,
    stimulusOutcomeLabel,
    WORK_ITEM_STATUSES,
    workItemStatusLabel,
    type BotInboxProjection,
    type BotInboxWorkItemDetail,
  } from "$lib/bot-inbox.js";

  type SectionTab = "all" | "gates" | "work-items" | "stimuli";

  let projection = $state<BotInboxProjection | null>(null);
  let loading = $state(true);
  let error = $state("");

  let agentId = $state("");
  let status = $state("");
  let gateStatus = $state("");
  let outcome = $state("");
  let activeTab = $state<SectionTab>("all");

  let selectedWorkItemId = $state<string | null>(null);
  let selectedDetail = $state<BotInboxWorkItemDetail | null>(null);
  let detailLoading = $state(false);
  let detailError = $state("");

  const activeFilters = $derived({ agentId, status, gateStatus, outcome });
  const filtersApplied = $derived(hasActiveInboxFilters(activeFilters));

  const agentOptions = $derived<readonly SelectOption[]>([
    { value: "", label: "All agents" },
    ...(projection?.summary.agents ?? []).map((a) => ({ value: a, label: a })),
  ]);

  const statusOptions: readonly SelectOption[] = [
    { value: "", label: "All work item states" },
    ...WORK_ITEM_STATUSES.map((s) => ({ value: s, label: workItemStatusLabel(s) })),
  ];

  const gateStatusOptions: readonly SelectOption[] = [
    { value: "", label: "All gate states" },
    ...DECISION_GATE_STATUSES.map((s) => ({ value: s, label: gateStatusLabel(s) })),
  ];

  const outcomeOptions: readonly SelectOption[] = [
    { value: "", label: "All stimulus outcomes" },
    ...STIMULUS_OUTCOMES.map((o) => ({ value: o, label: stimulusOutcomeLabel(o) })),
  ];

  async function loadInbox(): Promise<void> {
    loading = true;
    error = "";
    const res = await fetchBotInbox({
      ...(agentId ? { agentId } : {}),
      ...(status ? { status } : {}),
      ...(gateStatus ? { gateStatus } : {}),
      ...(outcome ? { outcome } : {}),
    });
    if (res.ok) {
      projection = res.data;
    } else {
      error = res.error;
    }
    loading = false;
  }

  async function toggleWorkItem(workItemId: string): Promise<void> {
    if (!workItemId) return;
    if (selectedWorkItemId === workItemId) {
      selectedWorkItemId = null;
      selectedDetail = null;
      detailError = "";
      return;
    }
    selectedWorkItemId = workItemId;
    selectedDetail = null;
    detailError = "";
    detailLoading = true;
    const res = await fetchWorkItemDetail(workItemId);
    if (selectedWorkItemId !== workItemId) return;
    if (res.ok) {
      selectedDetail = res.data;
    } else {
      detailError = res.error;
    }
    detailLoading = false;
  }

  function focusWorkItem(workItemId: string): void {
    if (!workItemId) return;
    if (activeTab !== "all" && activeTab !== "work-items") {
      activeTab = "work-items";
    }
    if (selectedWorkItemId !== workItemId) {
      void toggleWorkItem(workItemId);
    }
  }

  function clearFilters(): void {
    agentId = "";
    status = "";
    gateStatus = "";
    outcome = "";
    void loadInbox();
  }

  onMount(() => {
    void loadInbox();
  });
</script>

<CortexDeskShell>
  <PageHeader
    title="Bot Inbox"
    description="Durable work items, decision gates, and wakeup/stimulus outcomes projected from C1 RunLedger."
  >
    {#snippet meta()}
      <Badge tone="neutral">Read-only · C1 RunLedger</Badge>
    {/snippet}
    {#snippet actions()}
      <Button icon="retry" onclick={() => void loadInbox()} disabled={loading}>
        {loading ? "Refreshing…" : "Refresh"}
      </Button>
    {/snippet}
  </PageHeader>

  <div class="inbox-body">
    <div class="filters" role="region" aria-label="Inbox filters">
      <Select
        id="inbox-agent-filter"
        aria-label="Filter by agent"
        bind:value={agentId}
        options={agentOptions}
        onchange={() => void loadInbox()}
      />
      <Select
        id="inbox-status-filter"
        aria-label="Filter by work item status"
        bind:value={status}
        options={statusOptions}
        onchange={() => void loadInbox()}
      />
      <Select
        id="inbox-gate-filter"
        aria-label="Filter by decision gate status"
        bind:value={gateStatus}
        options={gateStatusOptions}
        onchange={() => void loadInbox()}
      />
      <Select
        id="inbox-outcome-filter"
        aria-label="Filter by stimulus outcome"
        bind:value={outcome}
        options={outcomeOptions}
        onchange={() => void loadInbox()}
      />
      {#if filtersApplied}
        <Button variant="ghost" size="sm" icon="x" onclick={clearFilters}>Clear filters</Button>
      {/if}
    </div>

    {#if error}
      <div class="banner banner-err" role="alert">
        <Icon name="alert" size="sm" />
        <span>{error}</span>
      </div>
    {/if}

    {#if projection && projection.warnings.length > 0}
      <div class="banner banner-warn" role="status">
        <Icon name="info" size="sm" />
        <div class="warn-lines">
          <strong>{projection.warnings.length} ledger {projection.warnings.length === 1 ? "warning" : "warnings"}</strong>
          <ul>
            {#each projection.warnings as w, idx (`${w.dbPath}-${idx}`)}
              <li><span class="mono">{w.dbPath}</span>: {w.message}</li>
            {/each}
          </ul>
        </div>
      </div>
    {/if}

    {#if loading && !projection}
      <p class="loading-note">Reading C1 RunLedger…</p>
    {:else if projection && isInboxEmpty(projection) && !filtersApplied}
      <EmptyState
        icon="inbox"
        title="No bot inbox facts yet"
        description="This view reads WorkItem, DecisionGate, and StimulusEvaluated facts directly from durable runs.db ledgers without creating any files or tables."
      />
    {:else if projection}
      <InboxSummaryStrip summary={projection.summary} />

      <div class="tabs" role="tablist" aria-label="Inbox sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "all"}
          class:active={activeTab === "all"}
          onclick={() => (activeTab = "all")}
        >
          All
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "gates"}
          class:active={activeTab === "gates"}
          onclick={() => (activeTab = "gates")}
        >
          Decision gates
          <span class="tab-count">{projection.decisionGates.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "work-items"}
          class:active={activeTab === "work-items"}
          onclick={() => (activeTab = "work-items")}
        >
          Work items
          <span class="tab-count">{projection.workItems.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "stimuli"}
          class:active={activeTab === "stimuli"}
          onclick={() => (activeTab = "stimuli")}
        >
          Wakeups & stimuli
          <span class="tab-count">{projection.stimuli.length}</span>
        </button>
      </div>

      <div class="sections">
        {#if activeTab === "all" || activeTab === "gates"}
          <DecisionGatesPanel
            gates={projection.decisionGates}
            onSelectWorkItem={focusWorkItem}
          />
        {/if}

        {#if activeTab === "all" || activeTab === "work-items"}
          <WorkItemsPanel
            workItems={projection.workItems}
            {selectedWorkItemId}
            {selectedDetail}
            {detailLoading}
            {detailError}
            onToggleSelect={(id) => void toggleWorkItem(id)}
          />
        {/if}

        {#if activeTab === "all" || activeTab === "stimuli"}
          <StimuliPanel
            stimuli={projection.stimuli}
            onSelectWorkItem={focusWorkItem}
          />
        {/if}
      </div>
    {/if}
  </div>
</CortexDeskShell>

<style>
  .inbox-body {
    display: flex;
    flex-direction: column;
    gap: 18px;
    padding: 0 32px 40px;
    max-width: 1200px;
    width: 100%;
    box-sizing: border-box;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 14px;
    border-radius: var(--cortex-r-ctl);
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
  }
  .banner-err {
    border: 1px solid var(--cortex-bad);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
  }
  .banner-warn {
    border: 1px solid var(--cortex-warn);
    background: var(--cortex-warn-tint);
    color: var(--cortex-text);
  }
  .warn-lines ul {
    margin: 4px 0 0;
    padding-left: 16px;
  }
  .mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
  }
  .loading-note {
    margin: 24px 0;
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text-3);
  }
  .tabs {
    display: flex;
    gap: 4px;
    border-bottom: 1px solid var(--cortex-line);
    padding-bottom: 6px;
    flex-wrap: wrap;
  }
  .tabs button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    cursor: pointer;
  }
  .tabs button:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .tabs button.active {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    box-shadow: inset 0 -2px 0 var(--cortex-accent);
  }
  .tab-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .sections {
    display: flex;
    flex-direction: column;
    gap: 24px;
  }
  @media (max-width: 640px) {
    .inbox-body {
      padding: 0 16px 32px;
    }
  }
</style>
