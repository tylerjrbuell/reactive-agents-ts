<script lang="ts">
  /**
   * Orca-style Bot Home / Overview tab rendered inside the single unified
   * 3rd right pane on `/autonomics?agentId=<id>`.
   *
   * Consolidates Bot info, `Needs you` (pending DecisionGates), `Recent
   * autonomous runs` (click-to-Inspect switches cleanly to the `Inspector` tab),
   * `Team delegations`, `Active waits`, `Work items`, and a compact `Triggers`
   * summary so the center pane stays 100% dedicated to Bot Home Chat.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import InspectorSection from "$lib/components/kit/InspectorSection.svelte";
  import GateAnswerActions from "$lib/components/bot-inbox/GateAnswerActions.svelte";
  import AutonomousRunCard from "$lib/components/autonomics/AutonomousRunCard.svelte";
  import FleetDelegationCard from "$lib/components/autonomics/FleetDelegationCard.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    autonomicStatusBadge,
    formatTriggerSummary,
    postureLabel,
  } from "$lib/autonomics.js";
  import {
    formatInboxTimestamp,
    formatWaitDeadline,
    gateKindLabel,
    waitStatusLabel,
    waitStatusTone,
    workItemStatusLabel,
    workItemStatusTone,
  } from "$lib/bot-inbox.js";
  import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";
  import type { BotInspectorContext } from "$lib/stores/inspector-host.js";

  interface Props {
    context: BotInspectorContext;
    onInspectRun: (run: BotAutonomousRunCard) => void;
    onInspectDelegation: (batch: FleetDelegationBatch, legId: string | null) => void;
    onOpenTriggers?: () => void;
  }

  const { context, onInspectRun, onInspectDelegation, onOpenTriggers }: Props = $props();

  const statusBadge = $derived(autonomicStatusBadge(context.entry));
  const postureText = $derived(postureLabel(context.entry.policySummary, context.entry.toolPosture));
  const triggerSummaryText = $derived(
    formatTriggerSummary(context.entry.trigger, context.entry.schedule),
  );
  const modelText = $derived(
    [context.entry.provider, context.entry.model].filter(Boolean).join(" / ") || "Default model",
  );
</script>

<div class="bot-overview" data-testid="bot-inspector-overview">
  <!-- Compact Bot Info card -->
  <section class="ov-info-card" aria-label="Bot summary">
    <div class="ov-info-head">
      <span class="ov-info-name" use:tooltip={context.entry.id}>{context.botName}</span>
      <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
    </div>
    <dl class="ov-info-grid">
      <div class="ov-info-row">
        <dt>Model</dt>
        <dd class="ov-mono" use:tooltip={modelText}>{modelText}</dd>
      </div>
      <div class="ov-info-row">
        <dt>Posture</dt>
        <dd>{postureText}</dd>
      </div>
      <div class="ov-info-row">
        <dt>Schedule</dt>
        <dd class="ov-mono" use:tooltip={triggerSummaryText}>{triggerSummaryText}</dd>
      </div>
    </dl>
  </section>

  <!-- Needs you / Pending DecisionGates -->
  <InspectorSection
    title="Needs you"
    ariaLabel="Needs you"
    count={context.pendingGates.length}
    countTone={context.pendingGates.length > 0 ? "warn" : "neutral"}
  >
    {#if context.pendingGates.length === 0}
      <p class="ov-empty">Nothing waiting on you.</p>
    {:else}
      <ul class="ov-list" data-testid="inspector-bot-gates">
        {#each context.pendingGates as gate (gate.gateId)}
          <li class="ov-gate" data-testid="inspector-gate-{gate.gateId}">
            <div class="ov-gate-top">
              <div class="ov-gate-badges">
                <Badge tone="warn">{gateKindLabel(gate.kind)}</Badge>
                <span class="ov-mono">{gate.gateId}</span>
              </div>
              <span class="ov-mono">{formatInboxTimestamp(gate.createdAt)}</span>
            </div>
            <p class="ov-gate-prompt">{gate.prompt}</p>
            <GateAnswerActions
              {gate}
              workItemVersion={context.workItemVersions[gate.workItemId]}
              compact
            />
          </li>
        {/each}
      </ul>
    {/if}
  </InspectorSection>

  <!-- Recent autonomous runs -->
  <InspectorSection
    title="Recent autonomous runs"
    ariaLabel="Recent autonomous runs"
    count={context.autonomousRuns.length}
  >
    {#if context.autonomousRuns.length === 0}
      <p class="ov-empty">No autonomous runs recorded yet.</p>
    {:else}
      <div class="ov-runs" data-testid="inspector-recent-runs">
        {#each context.autonomousRuns as run (run.runId)}
          <AutonomousRunCard {run} onInspect={onInspectRun} />
        {/each}
      </div>
    {/if}
  </InspectorSection>

  <!-- Team delegations (Orchestrator bots) -->
  {#if context.delegationBatches.length > 0}
    <InspectorSection
      title="Team delegations"
      ariaLabel="Team delegations"
      count={context.delegationBatches.length}
    >
      <div class="ov-runs" data-testid="inspector-delegations">
        {#each context.delegationBatches.slice(0, 5) as batch (batch.batchId)}
          <FleetDelegationCard {batch} onInspectLeg={onInspectDelegation} />
        {/each}
      </div>
    </InspectorSection>
  {/if}

  <!-- Active waits & Work items -->
  {#if context.pendingWaits.length > 0}
    <InspectorSection
      title="Active waits"
      ariaLabel="Active waits"
      count={context.pendingWaits.length}
    >
      <ul class="ov-list">
        {#each context.pendingWaits as wait (wait.waitId)}
          <li class="ov-item-row">
            <div class="ov-gate-top">
              <Badge tone={waitStatusTone(wait.status)}>{waitStatusLabel(wait.status)}</Badge>
              <span class="ov-mono">{formatWaitDeadline(wait.deadlineAt)}</span>
            </div>
            <span class="ov-mono">{wait.eventName}</span>
          </li>
        {/each}
      </ul>
    </InspectorSection>
  {/if}

  {#if context.workItems.length > 0}
    <InspectorSection
      title="Activity"
      ariaLabel="Bot work items"
      count={context.workItems.length}
    >
      <ul class="ov-list">
        {#each context.workItems.slice(0, 6) as item (item.workItemId)}
          <li>
            <a class="ov-item-link" href="/inbox?agentId={encodeURIComponent(item.agentId)}">
              <div class="ov-gate-top">
                <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                <span class="ov-mono">{formatInboxTimestamp(item.updatedAt)}</span>
              </div>
              <p class="ov-gate-prompt">{item.title}</p>
            </a>
          </li>
        {/each}
      </ul>
    </InspectorSection>
  {/if}

  <!-- Triggers / Automations summary -->
  <InspectorSection
    title="Triggers"
    ariaLabel="Triggers and automations summary"
    count={context.triggers.length}
  >
    <div class="ov-triggers" data-testid="inspector-triggers-summary">
      {#if context.triggers.length > 0}
        <ul class="ov-trigger-list">
          {#each context.triggers as trig (trig.id)}
            <li class="ov-trigger-row">
              <span class="ov-dot" class:ov-dot-on={trig.enabled} aria-hidden="true"></span>
              <span class="ov-trigger-name" use:tooltip={trig.name}>{trig.name}</span>
              <Badge tone={trig.enabled ? "ok" : "neutral"}>
                {trig.enabled ? "Active" : "Paused"}
              </Badge>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="ov-empty">No custom event triggers configured.</p>
      {/if}

      {#if onOpenTriggers}
        <div class="ov-trigger-foot">
          <Button
            size="sm"
            variant="ghost"
            icon="bolt"
            onclick={onOpenTriggers}
            data-testid="inspector-manage-triggers-btn"
          >
            Manage triggers
          </Button>
        </div>
      {/if}
    </div>
  </InspectorSection>
</div>

<style>
  .bot-overview {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 14px 14px 24px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .ov-info-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    min-width: 0;
  }
  .ov-info-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .ov-info-name {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ov-info-grid {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ov-info-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
    font-size: var(--cortex-t-2xs);
  }
  .ov-info-row dt {
    color: var(--cortex-text-3);
    flex-shrink: 0;
  }
  .ov-info-row dd {
    margin: 0;
    color: var(--cortex-text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    text-align: right;
  }
  .ov-empty {
    margin: 0;
    padding: 2px 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    line-height: 1.45;
  }
  .ov-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ov-gate, .ov-item-row, .ov-item-link {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 11px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    color: inherit;
    text-decoration: none;
    min-width: 0;
  }
  .ov-gate {
    border-left: 3px solid var(--cortex-warn);
  }
  .ov-item-link:hover {
    border-color: var(--cortex-line-strong);
    background: var(--cortex-surface-2);
  }
  .ov-gate-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .ov-gate-badges {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .ov-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ov-gate-prompt {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    line-height: 1.45;
  }
  .ov-runs {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .ov-triggers {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ov-trigger-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .ov-trigger-row {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 9px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
    min-width: 0;
  }
  .ov-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--cortex-text-3);
  }
  .ov-dot-on {
    background: var(--cortex-ok);
  }
  .ov-trigger-name {
    flex: 1 1 auto;
    min-width: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ov-trigger-foot {
    display: flex;
    justify-content: flex-start;
    padding-top: 2px;
  }
</style>
