<script lang="ts">
  /**
   * Collapsible Right Inspector alongside Chat (Train 4.1 A + UX Slice 3).
   * Projects C1 `RunLedger` facts (`Needs you` / `DecisionGate`s,
   * `Waiting` / `Active` / `Closed` `WorkItem`s, recent `StimulusEvaluated`
   * fires/skips) from the shared `botInboxStore`, with inline Approve / Deny /
   * Answer actions on pending `DecisionGate` rows.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import InspectorSection from "$lib/components/kit/InspectorSection.svelte";
  import LedgerEmptyState from "$lib/components/kit/LedgerEmptyState.svelte";
  import GateAnswerActions from "$lib/components/bot-inbox/GateAnswerActions.svelte";
  import TriggerInspectorSection from "$lib/components/chat/TriggerInspectorSection.svelte";
  import InspectorRunIntelligence from "$lib/components/chat/InspectorRunIntelligence.svelte";
  import {
    formatInboxTimestamp,
    formatWaitDeadline,
    gateKindLabel,
    hasActiveInboxFilters,
    sliceInspectorFacts,
    waitStatusLabel,
    waitStatusTone,
    workItemStatusLabel,
    workItemStatusTone,
  } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { canonicalRunsStore, resolveCanonicalAutonomousRun } from "$lib/stores/canonical-runs.js";
  import { buildPolicyBudgetSummary } from "$lib/policy-budget-summary.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
  } from "$lib/stores/inspector-host.js";
  import BotInspectorOverview from "$lib/components/autonomics/BotInspectorOverview.svelte";
  import {
    formatRunCost,
    formatRunDuration,
    runStatusLabel,
    runStatusTone,
  } from "$lib/bot-home-chat.js";

  interface Props {
    pathname?: string;
    onClose: () => void;
    /** When mounted inside the unified Chat Inspector drawer's `Ledger` tab, omit the outer frame/header. */
    embedded?: boolean;
    /** Optional callback to return to Bot Overview inside the unified Inspector. */
    onBackToOverview?: () => void;
  }

  let { pathname = "", onClose, embedded = false, onBackToOverview }: Props = $props();

  const onInboxRoute = $derived(pathname.startsWith("/inbox"));

  const inbox = $derived($botInboxStore);
  const chat = $derived($chatStore);
  const canonicalRuns = $derived($canonicalRunsStore);
  const focusedRun = $derived(
    $inspectedAutonomousRun
      ? resolveCanonicalAutonomousRun($inspectedAutonomousRun, canonicalRuns)
      : null,
  );
  const focusedTokensLabel = $derived.by(() => {
    const t = focusedRun?.tokensUsed;
    if (t === undefined || t <= 0) return null;
    return t >= 1000 ? `${(t / 1000).toFixed(1)}k tok` : `${t} tok`;
  });
  const focusedCallsLabel = $derived.by(() => {
    if (!focusedRun) return null;
    const count = focusedRun.toolCalls ?? focusedRun.iterations;
    return count !== undefined && count > 0 ? String(count) : null;
  });
  const botCtx = $derived($botWorkspaceInspectorContext);
  const activeSession = $derived(
    chat.activeSessionId ? chat.sessions.find((s) => s.sessionId === chat.activeSessionId) : undefined,
  );
  const slices = $derived(sliceInspectorFacts(inbox.projection, { maxClosed: 6, maxStimuli: 8 }));
  const policyBudget = $derived(
    buildPolicyBudgetSummary({
      session: activeSession,
      turns: chat.activeTurns,
      totals: chat.activeTotals,
      pendingGatesCount: slices.needsYouGates.length,
    }),
  );
  const filtered = $derived(hasActiveInboxFilters(inbox.filters));
  const workItemVersions = $derived.by(() => {
    const map: Record<string, number> = {};
    for (const item of inbox.projection?.workItems ?? []) {
      map[item.workItemId] = item.version;
    }
    return map;
  });
</script>

{#snippet ledgerBody()}
  {#if filtered}
    <div class="ins-note" role="status">
      <span>Showing filtered Inbox view.</span>
      <button type="button" class="ins-inline-btn" onclick={() => void botInboxStore.load({})}>
        Show all
      </button>
    </div>
  {/if}

  <div class="ins-scroll">
    {#if focusedRun}
      <section class="pb-card" aria-label="Inspected autonomous run" data-testid="inspector-autonomous-run">
        <div class="pb-head">
          <span class="pb-title">Autonomous run</span>
          <div class="flex items-center gap-1.5">
            <Badge tone={runStatusTone(focusedRun.status)}>{runStatusLabel(focusedRun.status)}</Badge>
            <IconButton
              icon="x"
              label={onBackToOverview ? "Back to Home" : "Clear inspected run"}
              size="sm"
              onclick={() => {
                inspectedAutonomousRun.set(null);
                onBackToOverview?.();
              }}
            />
          </div>
        </div>
        <p class="m-0 text-[12px] leading-snug text-[var(--cortex-text)]">{focusedRun.summary}</p>
        <dl class="pb-grid">
          <div class="pb-stat">
            <dt>Trigger</dt>
            <dd class="truncate">{focusedRun.triggerLabel}</dd>
          </div>
          <div class="pb-stat">
            <dt>Duration</dt>
            <dd data-testid="inspector-run-duration">{formatRunDuration(focusedRun.durationMs)}</dd>
          </div>
          <div class="pb-stat">
            <dt>Cost</dt>
            <dd>{formatRunCost(focusedRun.costUsd, focusedRun.costComplete)}</dd>
          </div>
          {#if focusedCallsLabel}
            <div class="pb-stat">
              <dt>Calls</dt>
              <dd data-testid="inspector-run-calls">{focusedCallsLabel}</dd>
            </div>
          {/if}
          {#if focusedTokensLabel}
            <div class="pb-stat">
              <dt>Tokens</dt>
              <dd data-testid="inspector-run-tokens">{focusedTokensLabel}</dd>
            </div>
          {/if}
        </dl>
        <div class="mt-2 flex items-center justify-between gap-2">
          <span class="font-mono text-[11px] text-[var(--cortex-text-3)]">{focusedRun.runId}</span>
          <Button size="sm" variant="ghost" icon="external" href="/run/{encodeURIComponent(focusedRun.runId)}">
            Open trace
          </Button>
        </div>
        <InspectorRunIntelligence runId={focusedRun.runId} status={focusedRun.status} />
      </section>
    {/if}

    {#if policyBudget.show}
      <section class="pb-card" aria-label="Policy and budget" data-testid="ledger-policy-budget">
        <div class="pb-head">
          <span class="pb-title">Policy &amp; Budget</span>
          {#if policyBudget.activeRun}
            <span class="pb-live">live</span>
          {/if}
        </div>
        <dl class="pb-grid">
          <div class="pb-stat">
            <dt>Calls</dt>
            <dd>{focusedCallsLabel ?? policyBudget.callsLabel}</dd>
          </div>
          <div class="pb-stat">
            <dt>Tokens</dt>
            <dd>{focusedTokensLabel ?? policyBudget.tokensLabel}</dd>
          </div>
          <div class="pb-stat">
            <dt>Cost</dt>
            <dd>{focusedRun ? formatRunCost(focusedRun.costUsd, focusedRun.costComplete) : policyBudget.costLabel}</dd>
          </div>
        </dl>
        {#if policyBudget.policy.show}
          <div class="pb-policy" data-testid="ledger-policy-status">
            <Badge tone={policyBudget.policy.tone}>{policyBudget.policy.label}</Badge>
            {#if policyBudget.policy.detail}
              <span class="pb-detail">{policyBudget.policy.detail}</span>
            {/if}
          </div>
        {/if}
      </section>
    {/if}

    {#if inbox.error}
      <div class="ins-error" role="alert">
        <Icon name="alert" size="sm" />
        <span>{inbox.error}</span>
      </div>
    {/if}

    {#if inbox.loading && !inbox.projection}
      <p class="ins-empty-copy">Reading RunLedger…</p>
    {:else if !inbox.projection || slices.totalFacts === 0}
      <LedgerEmptyState
        compact
        icon="inbox"
        title="No ledger facts yet"
        message="Pending gates, work items, and stimulus evaluations appear here as agents write to runs.db."
      >
        {#snippet action()}
          {#if !onInboxRoute}
            <Button size="sm" icon="inbox" href="/inbox">Open Inbox</Button>
          {/if}
        {/snippet}
      </LedgerEmptyState>
    {:else}
      <!-- Needs you -->
      <InspectorSection
        title="Needs you"
        ariaLabel="Needs you"
        count={slices.attentionCount}
        countTone={slices.attentionCount > 0 ? "warn" : "neutral"}
      >
        {#if slices.needsYouGates.length === 0 && slices.needsYouItems.length === 0}
          <p class="sec-none">Nothing waiting on you.</p>
        {:else}
          <ul class="fact-list">
            {#each slices.needsYouGates as gate (gate.gateId)}
              <li>
                <div class="fact-row fact-warn fact-interactive">
                  <a class="fact-gate-link" href="/inbox">
                    <div class="fact-top">
                      <Badge tone="warn">{gateKindLabel(gate.kind)}</Badge>
                      <span class="fact-time">{formatInboxTimestamp(gate.createdAt)}</span>
                    </div>
                    <p class="fact-text">{gate.prompt}</p>
                  </a>
                  <GateAnswerActions
                    {gate}
                    workItemVersion={workItemVersions[gate.workItemId]}
                    compact
                  />
                </div>
              </li>
            {/each}
            {#each slices.needsYouItems as item (item.workItemId)}
              <li>
                <a class="fact-row fact-warn" href="/inbox">
                  <div class="fact-top">
                    <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                    <span class="fact-time">{formatInboxTimestamp(item.updatedAt)}</span>
                  </div>
                  <p class="fact-text">{item.title}</p>
                  <span class="fact-meta">{item.agentId}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </InspectorSection>

      <!-- Waiting -->
      <InspectorSection
        title="Waiting"
        ariaLabel="Waiting work items and durable waits"
        count={slices.waitingItems.length + slices.pendingWaitsCount}
      >
        {#if slices.waitingItems.length === 0 && slices.pendingWaits.length === 0}
          <p class="sec-none">No waiting items or durable waits.</p>
        {:else}
          <ul class="fact-list">
            {#each slices.pendingWaits as wait (wait.waitId)}
              <li>
                <a class="fact-row" href="/autonomics">
                  <div class="fact-top">
                    <Badge tone={waitStatusTone(wait.status)}>{waitStatusLabel(wait.status)}</Badge>
                    <span class="fact-time">{formatWaitDeadline(wait.deadlineAt)}</span>
                  </div>
                  <p class="fact-text fact-mono">{wait.eventName}</p>
                  <span class="fact-meta">
                    {wait.workItemId ? `Work item ${wait.workItemId}` : "Event or deadline"}
                  </span>
                </a>
              </li>
            {/each}
            {#each slices.waitingItems as item (item.workItemId)}
              <li>
                <a class="fact-row" href="/inbox">
                  <div class="fact-top">
                    <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                    <span class="fact-time">{formatInboxTimestamp(item.updatedAt)}</span>
                  </div>
                  <p class="fact-text">{item.title}</p>
                  <span class="fact-meta">{item.agentId}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </InspectorSection>

      <!-- Active -->
      <InspectorSection title="Active" ariaLabel="Active work items" count={slices.activeItems.length}>
        {#if slices.activeItems.length === 0}
          <p class="sec-none">No active items.</p>
        {:else}
          <ul class="fact-list">
            {#each slices.activeItems as item (item.workItemId)}
              <li>
                <a class="fact-row" href="/inbox">
                  <div class="fact-top">
                    <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                    <span class="fact-time">{formatInboxTimestamp(item.updatedAt)}</span>
                  </div>
                  <p class="fact-text">{item.title}</p>
                  <span class="fact-meta">{item.agentId}</span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </InspectorSection>

      <!-- Closed -->
      <InspectorSection title="Closed" ariaLabel="Closed work items" count={slices.closedTotal}>
        {#if slices.closedItems.length === 0}
          <p class="sec-none">No closed items.</p>
        {:else}
          <ul class="fact-list">
            {#each slices.closedItems as item (item.workItemId)}
              <li>
                <a class="fact-row fact-muted" href="/inbox">
                  <div class="fact-top">
                    <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                    <span class="fact-time">{formatInboxTimestamp(item.updatedAt)}</span>
                  </div>
                  <p class="fact-text">{item.title}</p>
                </a>
              </li>
            {/each}
          </ul>
          {#if slices.closedTotal > slices.closedItems.length}
            <a class="sec-more" href="/inbox">View all {slices.closedTotal} closed in Inbox</a>
          {/if}
        {/if}
      </InspectorSection>
    {/if}

    <!-- StimulusPipeline Trigger Inspector (always visible so Simulate dry-run stays accessible) -->
    <TriggerInspectorSection
      stimuli={slices.recentStimuli}
      allStimuli={inbox.projection?.stimuli ?? []}
      firedCount={slices.firedStimuliCount}
      skippedCount={slices.skippedStimuliCount}
      totalCount={slices.stimuliTotal}
    />
  </div>
{/snippet}

{#if embedded}
  <div class="ledger-embedded" data-testid="chat-ledger-inspector">
    <div class="ins-subbar">
      <span class="ins-caption">RunLedger</span>
      <div class="ins-actions">
        {#if !onInboxRoute}
          <a class="ins-link" href="/inbox">Full inbox</a>
        {/if}
        <IconButton
          icon="retry"
          label={inbox.loading ? "Refreshing ledger facts" : "Refresh ledger facts"}
          disabled={inbox.loading}
          onclick={() => void botInboxStore.refresh()}
        />
      </div>
    </div>
    {@render ledgerBody()}
  </div>
{:else}
  <aside
    class="ledger-inspector"
    aria-label={botCtx && !focusedRun ? "Bot Overview inspector" : "RunLedger inspector"}
    data-testid="chat-ledger-inspector"
  >
    <header class="ins-header">
      <div class="ins-title-wrap">
        <Icon name={botCtx && !focusedRun ? "daemon" : "inbox"} size="sm" />
        <h2 class="ins-title">{botCtx && !focusedRun ? "Bot Overview" : "Ledger"}</h2>
        {#if botCtx && focusedRun}
          <Button
            size="sm"
            variant="ghost"
            icon="back"
            onclick={() => inspectedAutonomousRun.set(null)}
            data-testid="inspector-back-to-overview"
          >
            Overview
          </Button>
        {:else if slices.attentionCount > 0}
          <Badge tone="warn">{slices.attentionCount}</Badge>
        {/if}
      </div>
      <div class="ins-actions">
        <IconButton
          icon="retry"
          label={inbox.loading ? "Refreshing ledger facts" : "Refresh ledger facts"}
          disabled={inbox.loading}
          onclick={() => void botInboxStore.refresh()}
        />
        <IconButton icon="x" label="Close inspector" onclick={onClose} />
      </div>
    </header>

    {#if botCtx && !focusedRun}
      <BotInspectorOverview
        context={botCtx}
        onInspectRun={(run) => inspectedAutonomousRun.set(run)}
        onInspectDelegation={(batch, legId) => inspectedDelegation.set({ batch, selectedLegId: legId })}
      />
    {:else}
      <div class="ins-subbar">
        <span class="ins-caption">RunLedger</span>
        {#if !onInboxRoute}
          <a class="ins-link" href="/inbox">Full inbox</a>
        {/if}
      </div>
      {@render ledgerBody()}
    {/if}
  </aside>
{/if}

<style>
  .ledger-embedded {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    color: var(--cortex-text);
  }
  .ledger-inspector {
    display: flex;
    flex-direction: column;
    width: 292px;
    max-width: 88vw;
    height: 100%;
    min-height: 0;
    flex-shrink: 0;
    border-left: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    box-sizing: border-box;
  }
  .ins-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 44px;
    padding: 6px 10px 6px 14px;
    border-bottom: 1px solid var(--cortex-line);
    flex-shrink: 0;
  }
  .ins-title-wrap {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .ins-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .ins-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .ins-subbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 14px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-0, var(--cortex-canvas));
    flex-shrink: 0;
  }
  .ins-caption {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .ins-link {
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    color: var(--cortex-accent);
    text-decoration: none;
    white-space: nowrap;
  }
  .ins-link:hover {
    text-decoration: underline;
  }
  .ins-note {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 14px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    flex-shrink: 0;
  }
  .ins-inline-btn {
    border: 0;
    padding: 0;
    background: transparent;
    color: var(--cortex-accent);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    cursor: pointer;
  }
  .ins-inline-btn:hover {
    text-decoration: underline;
  }
  .ins-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 12px 20px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .pb-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-0, var(--cortex-canvas));
  }
  .pb-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .pb-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text-2);
  }
  .pb-live {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-accent);
  }
  .pb-grid {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .pb-stat {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .pb-stat dt {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    flex-shrink: 0;
  }
  .pb-stat dd {
    margin: 0;
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text);
    text-align: right;
    overflow-wrap: anywhere;
  }
  .pb-policy {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--cortex-line);
  }
  .pb-detail {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .ins-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid var(--cortex-bad);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-bad-tint);
    color: var(--cortex-bad);
    font-size: var(--cortex-t-2xs);
    line-height: var(--cortex-lh-ui);
  }
  .ins-empty-copy {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text-3);
  }
  .sec-none {
    margin: 0;
    padding: 4px 2px 2px;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .fact-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
  }
  .fact-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 4px;
    border-bottom: 1px solid var(--cortex-line);
    background: transparent;
    color: var(--cortex-text);
    text-decoration: none;
    transition: background var(--cortex-d-fast) ease;
  }
  .fact-row:hover {
    background: var(--cortex-surface-2);
  }
  .fact-warn {
    box-shadow: inset 2px 0 0 var(--cortex-warn);
    padding-left: 8px;
  }
  .fact-interactive:hover {
    background: transparent;
  }
  .fact-gate-link {
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: inherit;
    text-decoration: none;
  }
  .fact-gate-link:hover .fact-text {
    color: var(--cortex-accent);
  }
  .fact-muted {
    opacity: 0.78;
  }
  .fact-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .fact-time {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .fact-text {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: 1.35;
    color: var(--cortex-text);
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .fact-meta {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fact-mono {
    font-family: var(--cortex-font-data);
  }
  .sec-more {
    padding: 2px 2px 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-accent);
    text-decoration: none;
  }
  .sec-more:hover {
    text-decoration: underline;
  }
  @media (prefers-reduced-motion: reduce) {
    .fact-row {
      transition: none;
    }
  }
</style>
