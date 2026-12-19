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
  import GateAnswerActions from "$lib/components/bot-inbox/GateAnswerActions.svelte";
  import {
    formatInboxTimestamp,
    gateKindLabel,
    hasActiveInboxFilters,
    sliceInspectorFacts,
    stimulusOutcomeLabel,
    stimulusOutcomeTone,
    workItemStatusLabel,
    workItemStatusTone,
  } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { buildPolicyBudgetSummary } from "$lib/policy-budget-summary.js";

  interface Props {
    onClose: () => void;
  }

  let { onClose }: Props = $props();

  const inbox = $derived($botInboxStore);
  const chat = $derived($chatStore);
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

<aside
  class="ledger-inspector"
  aria-label="RunLedger inspector"
  data-testid="chat-ledger-inspector"
>
  <header class="ins-header">
    <div class="ins-title-wrap">
      <Icon name="inbox" size="sm" />
      <h2 class="ins-title">Ledger</h2>
      {#if slices.attentionCount > 0}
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
      <IconButton icon="x" label="Close ledger inspector" onclick={onClose} />
    </div>
  </header>

  <div class="ins-subbar">
    <span class="ins-caption">C1 RunLedger</span>
    <a class="ins-link" href="/inbox">Full inbox</a>
  </div>

  {#if filtered}
    <div class="ins-note" role="status">
      <span>Showing filtered Inbox view.</span>
      <button type="button" class="ins-inline-btn" onclick={() => void botInboxStore.load({})}>
        Show all
      </button>
    </div>
  {/if}

  <div class="ins-scroll">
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
            <dd>{policyBudget.callsLabel}</dd>
          </div>
          <div class="pb-stat">
            <dt>Tokens</dt>
            <dd>{policyBudget.tokensLabel}</dd>
          </div>
          <div class="pb-stat">
            <dt>Cost</dt>
            <dd>{policyBudget.costLabel}</dd>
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
      <p class="ins-empty-copy">Reading C1 RunLedger…</p>
    {:else if !inbox.projection || slices.totalFacts === 0}
      <div class="ins-empty">
        <p class="ins-empty-title">No ledger facts yet</p>
        <p class="ins-empty-copy">
          Pending gates, work items, and stimulus evaluations will appear here as agents write to durable runs.db ledgers.
        </p>
        <Button size="sm" icon="inbox" href="/inbox">Open Inbox</Button>
      </div>
    {:else}
      <!-- Needs you -->
      <section class="ins-section" aria-label="Needs you">
        <div class="sec-head">
          <span class="sec-title">Needs you</span>
          <span class="sec-count" class:warn={slices.attentionCount > 0}>{slices.attentionCount}</span>
        </div>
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
      </section>

      <!-- Waiting -->
      <section class="ins-section" aria-label="Waiting work items">
        <div class="sec-head">
          <span class="sec-title">Waiting</span>
          <span class="sec-count">{slices.waitingItems.length}</span>
        </div>
        {#if slices.waitingItems.length === 0}
          <p class="sec-none">No waiting items.</p>
        {:else}
          <ul class="fact-list">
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
      </section>

      <!-- Active -->
      <section class="ins-section" aria-label="Active work items">
        <div class="sec-head">
          <span class="sec-title">Active</span>
          <span class="sec-count">{slices.activeItems.length}</span>
        </div>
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
      </section>

      <!-- Closed -->
      <section class="ins-section" aria-label="Closed work items">
        <div class="sec-head">
          <span class="sec-title">Closed</span>
          <span class="sec-count">{slices.closedTotal}</span>
        </div>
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
      </section>

      <!-- Recent stimuli -->
      <section class="ins-section" aria-label="Recent stimulus evaluations">
        <div class="sec-head">
          <span class="sec-title">Stimuli</span>
          <span class="sec-count">{slices.firedStimuliCount} fired, {slices.skippedStimuliCount} skipped</span>
        </div>
        {#if slices.recentStimuli.length === 0}
          <p class="sec-none">No stimulus evaluations recorded.</p>
        {:else}
          <ul class="fact-list">
            {#each slices.recentStimuli as stim (stim.evaluationId)}
              <li>
                <a class="fact-row" href="/inbox">
                  <div class="fact-top">
                    <Badge tone={stimulusOutcomeTone(stim.outcome)}>{stimulusOutcomeLabel(stim.outcome)}</Badge>
                    <span class="fact-time">{formatInboxTimestamp(stim.timestamp)}</span>
                  </div>
                  <p class="fact-text mono">{stim.ruleId}</p>
                  <span class="fact-meta">{stim.reason}</span>
                </a>
              </li>
            {/each}
          </ul>
          {#if slices.stimuliTotal > slices.recentStimuli.length}
            <a class="sec-more" href="/inbox">View all {slices.stimuliTotal} stimuli in Inbox</a>
          {/if}
        {/if}
      </section>
    {/if}
  </div>
</aside>

<style>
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
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }
  .pb-stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .pb-stat dt {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .pb-stat dd {
    margin: 0;
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
  .ins-empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 2px;
  }
  .ins-empty-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    color: var(--cortex-text);
  }
  .ins-empty-copy {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text-3);
  }
  .ins-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 2px;
  }
  .sec-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text-2);
  }
  .sec-count {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .sec-count.warn {
    color: var(--cortex-warn);
    font-weight: 600;
  }
  .sec-none {
    margin: 0;
    padding: 0 2px;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .fact-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--cortex-line);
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
  .fact-text.mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
  }
  .fact-meta {
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
