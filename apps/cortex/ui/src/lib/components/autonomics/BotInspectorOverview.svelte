<script lang="ts">
  /**
   * Unboxed, high-signal Orca-style Bot Home / Overview tab rendered inside
   * the single unified 3rd right pane on `/autonomics?agentId=<id>`.
   *
   * - Unboxed ~48px Bot header (`28px` rounded avatar, 2 tight lines, 3 quiet
   *   `14px` ghost icons right-aligned).
   * - Zero nested card-inside-card borders: sections separated cleanly with
   *   whitespace and muted `11px` sentence-case micro-headings (`In progress`,
   *   `Waiting`, `Completed`, `Triggers & Automations`).
   * - `26px` single-line rows: `12-13px` semantic outline dot/check/clock ->
   *   truncated title -> right-aligned `11px` `tabular-nums` age/countdown,
   *   plus quiet `Show N more` footer when > 5 completed rows.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import GateAnswerActions from "$lib/components/bot-inbox/GateAnswerActions.svelte";
  import FleetDelegationCard from "$lib/components/autonomics/FleetDelegationCard.svelte";
  import BotWorkersSection from "$lib/components/autonomics/BotWorkersSection.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { autonomicStatusBadge, postureLabel } from "$lib/autonomics.js";
  import { formatWaitDeadline, gateKindLabel } from "$lib/bot-inbox.js";
  import {
    formatCompactAge,
    formatNextTriggerCountdown,
    groupBotRuns,
    reconcileBotAutonomousRuns,
    reconcileBotOverviewEntry,
    sliceCompletedRuns,
  } from "$lib/bot-overview-rows.js";
  import { canonicalRunsStore } from "$lib/stores/canonical-runs.js";
  import { truncateRunSummary, type BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";
  import { triggersStore } from "$lib/stores/triggers-store.js";
  import type { BotInspectorContext } from "$lib/stores/inspector-host.js";

  interface Props {
    context: BotInspectorContext | null | undefined;
    onInspectRun: (run: BotAutonomousRunCard) => void;
    onInspectDelegation: (batch: FleetDelegationBatch, legId: string | null) => void;
    onOpenTriggers?: () => void;
    onOpenSettings?: () => void;
  }

  const {
    context,
    onInspectRun,
    onInspectDelegation,
    onOpenTriggers,
    onOpenSettings,
  }: Props = $props();

  let showAllCompleted = $state(false);

  const canonicalRuns = $derived($canonicalRunsStore);
  const rawAutonomousRuns = $derived(Array.isArray(context?.autonomousRuns) ? context.autonomousRuns : []);
  const botId = $derived(context?.botId ?? context?.entry?.id);
  const autonomousRuns = $derived(reconcileBotAutonomousRuns(rawAutonomousRuns, canonicalRuns, botId));
  const rawEntry = $derived(context?.entry ?? null);
  const entry = $derived(
    rawEntry ? reconcileBotOverviewEntry(rawEntry, rawAutonomousRuns, autonomousRuns, canonicalRuns) : null,
  );
  const statusBadge = $derived(entry ? autonomicStatusBadge(entry) : null);
  const postureText = $derived(entry ? postureLabel(entry.policySummary, entry.toolPosture) : "");
  const modelShort = $derived(entry?.model?.trim() || entry?.provider?.trim() || "Default");
  const subtitleText = $derived(statusBadge ? `${statusBadge.label} · ${modelShort} · ${postureText}` : modelShort);
  const avatarInitials = $derived(
    ((context?.botName || entry?.id) ?? "")
      .split(/[\s_-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? "")
      .join("") || "B",
  );

  const delegationBatches = $derived(Array.isArray(context?.delegationBatches) ? context.delegationBatches : []);
  const pendingGates = $derived(Array.isArray(context?.pendingGates) ? context.pendingGates : []);
  const pendingWaits = $derived(Array.isArray(context?.pendingWaits) ? context.pendingWaits : []);
  const triggers = $derived(Array.isArray(context?.triggers) ? context.triggers : []);
  const workItemVersions = $derived(context?.workItemVersions ?? {});

  const grouped = $derived(groupBotRuns(autonomousRuns));
  const completedSlice = $derived(sliceCompletedRuns(grouped.completed, showAllCompleted, 5));
  const waitingCount = $derived(pendingGates.length + pendingWaits.length);

  function runRowTitle(run: BotAutonomousRunCard): string {
    const summary = truncateRunSummary(run.summary, 80);
    return summary || run.triggerLabel || run.runId;
  }
</script>

<div class="bot-overview" data-testid="bot-inspector-overview">
  {#if context && entry}
  <!-- Unboxed ~48px Bot header -->
  <header class="ov-head" data-testid="overview-bot-header">
    <div class="ov-avatar" aria-hidden="true">{avatarInitials}</div>
    <div class="ov-head-meta">
      <div class="ov-head-name" use:tooltip={entry.id}>{context.botName || entry.name || entry.id}</div>
      <div class="ov-head-sub" use:tooltip={subtitleText}>{subtitleText}</div>
    </div>
    <div class="ov-head-actions">
      {#if entry.configured && context.onTogglePause}
        <IconButton
          icon={entry.status === "paused" ? "play" : "pause"}
          size="sm"
          label={entry.status === "paused" ? "Resume bot" : "Pause bot"}
          disabled={context.busy}
          onclick={context.onTogglePause}
        />
      {/if}
      {#if entry.configured && context.onRunNow}
        <IconButton
          icon="bolt"
          size="sm"
          label="Run now"
          disabled={context.busy}
          onclick={context.onRunNow}
        />
      {/if}
      {#if onOpenSettings}
        <IconButton
          icon="settings"
          size="sm"
          label="Bot settings"
          onclick={onOpenSettings}
        />
      {/if}
    </div>
  </header>

  <!-- In progress -->
  {#if grouped.inProgress.length > 0 || delegationBatches.length > 0}
    <section class="ov-section" aria-label="In progress" data-testid="overview-in-progress">
      <h4 class="ov-heading">In progress</h4>
      {#if grouped.inProgress.length > 0}
        <ul class="ov-rows">
          {#each grouped.inProgress as run (run.runId)}
            <li>
              <button
                type="button"
                class="ov-row"
                data-testid="overview-run-row-{run.runId}"
                onclick={() => onInspectRun(run)}
              >
                <span class="ov-icon ov-tone-warn" aria-hidden="true">
                  <Icon name="clock" size="sm" />
                </span>
                <span class="ov-row-title" use:tooltip={runRowTitle(run)}>{runRowTitle(run)}</span>
                <span class="ov-row-time">{formatCompactAge(run.startedAt)}</span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if delegationBatches.length > 0}
        <div class="ov-delegations" data-testid="inspector-delegations">
          {#each delegationBatches.slice(0, 5) as batch (batch.batchId)}
            <FleetDelegationCard {batch} onInspectLeg={onInspectDelegation} />
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  <!-- Waiting (DecisionGates + Active waits) -->
  <section class="ov-section" aria-label="Waiting" data-testid="overview-waiting">
    <h4 class="ov-heading">
      Waiting{#if waitingCount > 0}<span class="ov-heading-count">{waitingCount}</span>{/if}
    </h4>
    {#if waitingCount === 0}
      <p class="ov-empty">Nothing waiting on you.</p>
    {:else}
      {#if pendingGates.length > 0}
        <ul class="ov-gate-list" data-testid="inspector-bot-gates">
          {#each pendingGates as gate (gate.gateId)}
            <li class="ov-gate-item" data-testid="inspector-gate-{gate.gateId}">
              <div class="ov-row ov-row-static">
                <span class="ov-icon ov-tone-warn" aria-hidden="true">
                  <Icon name="alert-circle" size="sm" />
                </span>
                <span class="ov-row-title" use:tooltip={gate.prompt}>
                  {gateKindLabel(gate.kind)}: {gate.prompt}
                </span>
                <span class="ov-row-time">{formatCompactAge(gate.createdAt)}</span>
              </div>
              <div class="ov-gate-actions">
                <GateAnswerActions
                  {gate}
                  workItemVersion={workItemVersions[gate.workItemId]}
                  compact
                />
              </div>
            </li>
          {/each}
        </ul>
      {/if}

      {#if pendingWaits.length > 0}
        <ul class="ov-rows">
          {#each pendingWaits as wait (wait.waitId)}
            <li class="ov-row ov-row-static">
              <span class="ov-icon ov-tone-warn" aria-hidden="true">
                <Icon name="clock" size="sm" />
              </span>
              <span class="ov-row-title" use:tooltip={wait.eventName}>{wait.eventName}</span>
              <span class="ov-row-time">{formatWaitDeadline(wait.deadlineAt)}</span>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </section>

  <!-- Completed -->
  <section class="ov-section" aria-label="Completed" data-testid="inspector-recent-runs">
    <h4 class="ov-heading">
      Completed{#if grouped.completed.length > 0}<span class="ov-heading-count">{grouped.completed.length}</span>{/if}
    </h4>
    {#if grouped.completed.length === 0}
      <p class="ov-empty">No completed runs yet.</p>
    {:else}
      <ul class="ov-rows">
        {#each completedSlice.visible as run (run.runId)}
          {@const failed = run.status === "failed" || run.status === "error"}
          {@const stopped = run.status === "stopped" || run.status === "cancelled"}
          <li>
            <button
              type="button"
              class="ov-row"
              data-testid="overview-run-row-{run.runId}"
              data-run-status={run.status}
              onclick={() => onInspectRun(run)}
            >
              <span
                class="ov-icon {failed ? 'ov-tone-bad' : stopped ? 'ov-tone-muted' : 'ov-tone-ok'}"
                aria-hidden="true"
              >
                <Icon name={failed ? "alert-circle" : stopped ? "stop" : "check-circle"} size="sm" />
              </span>
              <span class="ov-row-title" use:tooltip={runRowTitle(run)}>{runRowTitle(run)}</span>
              <span class="ov-row-time">{formatCompactAge(run.completedAt ?? run.startedAt)}</span>
            </button>
          </li>
        {/each}
      </ul>
      {#if completedSlice.hiddenCount > 0}
        <button
          type="button"
          class="ov-more-btn"
          data-testid="overview-show-more-runs"
          onclick={() => (showAllCompleted = true)}
        >
          Show {completedSlice.hiddenCount} more
        </button>
      {:else if showAllCompleted && grouped.completed.length > 5}
        <button
          type="button"
          class="ov-more-btn"
          data-testid="overview-show-less-runs"
          onclick={() => (showAllCompleted = false)}
        >
          Show less
        </button>
      {/if}
    {/if}
  </section>

  <!-- Dynamic Subagent Workers -->
  <BotWorkersSection {entry} onNotice={context.onNotice} />

  <!-- Reflexes -->
  <section class="ov-section" aria-label="Reflexes" data-testid="inspector-triggers-summary">
    <div class="ov-heading-row">
      <h4 class="ov-heading">
        Reflexes{#if triggers.length > 0}<span class="ov-heading-count">{triggers.length}</span>{/if}
      </h4>
      <div class="ov-heading-actions">
        <button
          type="button"
          class="ov-inline-link"
          data-testid="inspector-add-reflex-btn"
          onclick={() => triggersStore.openCreate(entry.id)}
        >
          + Add reflex
        </button>
        {#if onOpenTriggers}
          <button
            type="button"
            class="ov-inline-link"
            data-testid="inspector-manage-triggers-btn"
            onclick={onOpenTriggers}
          >
            Manage
          </button>
        {/if}
      </div>
    </div>
    {#if triggers.length === 0}
      <p class="ov-empty">No reflexes attached yet.</p>
    {:else}
      <ul class="ov-rows">
        {#each triggers as trig (trig.id)}
          <li class="ov-row ov-row-static" data-testid="overview-trigger-row-{trig.id}">
            <span
              class="ov-dot"
              class:ov-dot-on={trig.enabled}
              aria-hidden="true"
            ></span>
            <span class="ov-row-title" use:tooltip={trig.name}>{trig.name}</span>
            <span class="ov-row-time" data-testid="overview-trigger-time-{trig.id}">
              {formatNextTriggerCountdown(trig)}
            </span>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
  {:else}
    <p class="ov-empty">Loading bot overview…</p>
  {/if}
</div>

<style>
  .bot-overview {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 10px 12px 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  /* Unboxed ~48px Bot header */
  .ov-head {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 2px 2px 10px;
    border-bottom: 1px solid var(--cortex-line);
    min-width: 0;
  }
  .ov-avatar {
    width: 28px;
    height: 28px;
    border-radius: 7px;
    background: var(--cortex-surface-2);
    border: 1px solid var(--cortex-line);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-2xs);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    letter-spacing: -0.02em;
  }
  .ov-head-meta {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .ov-head-name {
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    line-height: 1.25;
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ov-head-sub {
    font-size: var(--cortex-t-2xs);
    line-height: 1.3;
    color: var(--cortex-text-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ov-head-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }

  /* Unboxed sections separated by whitespace + muted 11px sentence-case micro-headings */
  .ov-section {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .ov-heading-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ov-heading {
    margin: 0;
    padding: 0 4px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    color: var(--cortex-text-3);
    line-height: 1.4;
  }
  .ov-heading-count {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .ov-inline-link {
    border: 0;
    background: transparent;
    padding: 0 4px;
    color: var(--cortex-text-3);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
    transition: color var(--cortex-d-fast) ease;
  }
  .ov-inline-link:hover {
    color: var(--cortex-text);
  }
  .ov-inline-link:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }

  .ov-empty {
    margin: 0;
    padding: 2px 4px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    line-height: 1.45;
  }

  /* 26px single-line rows */
  .ov-rows {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .ov-row {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    height: 26px;
    padding: 0 5px;
    border: 0;
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: var(--cortex-text);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    text-align: left;
    cursor: pointer;
    min-width: 0;
    box-sizing: border-box;
    transition: background var(--cortex-d-fast) ease;
  }
  button.ov-row:hover {
    background: var(--cortex-surface-2);
  }
  button.ov-row:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -1px;
  }
  .ov-row-static {
    cursor: default;
  }
  .ov-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    color: var(--cortex-text-3);
  }
  .ov-icon :global(.cx-icon) {
    width: 13px;
    height: 13px;
  }
  .ov-tone-ok {
    color: var(--cortex-ok);
  }
  .ov-tone-warn {
    color: var(--cortex-warn);
  }
  .ov-tone-bad {
    color: var(--cortex-bad);
  }
  .ov-tone-muted {
    color: var(--cortex-text-3);
  }
  .ov-row-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cortex-text);
  }
  .ov-row-time {
    flex-shrink: 0;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
    text-align: right;
  }

  .ov-dot {
    width: 6px;
    height: 6px;
    margin: 0 4px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--cortex-text-3);
  }
  .ov-dot-on {
    background: var(--cortex-ok);
  }

  .ov-gate-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .ov-gate-item {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 2px 0 6px 8px;
    border-left: 2px solid var(--cortex-warn);
    min-width: 0;
  }
  .ov-gate-actions {
    padding-left: 5px;
  }

  .ov-delegations {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 4px;
    min-width: 0;
  }

  .ov-more-btn {
    align-self: flex-start;
    margin-top: 2px;
    padding: 3px 6px;
    border: 0;
    border-radius: var(--cortex-r-chip);
    background: transparent;
    color: var(--cortex-text-3);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .ov-more-btn:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .ov-more-btn:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }

  @media (prefers-reduced-motion: reduce) {
    .ov-row,
    .ov-more-btn,
    .ov-inline-link {
      transition: none;
    }
  }
</style>
