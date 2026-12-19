<script lang="ts">
  /**
   * List of C1 RunLedger `DecisionGate` facts (pending first) with inline
   * Approve / Deny / Answer actions for pending gates.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import GateAnswerActions from "./GateAnswerActions.svelte";
  import {
    formatGateResolution,
    formatInboxTimestamp,
    gateKindLabel,
    gateStatusLabel,
    gateStatusTone,
    type BotInboxDecisionGate,
  } from "$lib/bot-inbox.js";

  interface Props {
    gates: readonly BotInboxDecisionGate[];
    workItemVersions?: Readonly<Record<string, number>>;
    onSelectWorkItem?: (workItemId: string) => void;
  }

  let { gates, workItemVersions = {}, onSelectWorkItem }: Props = $props();
</script>

<section class="panel" aria-label="Decision gates">
  <header class="panel-head">
    <h2>Decision gates</h2>
    <Badge tone="neutral" data>{gates.length}</Badge>
  </header>

  {#if gates.length === 0}
    <EmptyState
      icon="checklist"
      title="No decision gates"
      description="Approvals, questions, and decision prompts recorded by durable bots will appear here."
    />
  {:else}
    <ul class="list">
      {#each gates as gate (gate.gateId)}
        {@const resolution = formatGateResolution(gate)}
        <li class="card" class:card-pending={gate.status === "pending"}>
          <div class="row-top">
            <div class="badges">
              <Badge tone={gateStatusTone(gate.status)}>{gateStatusLabel(gate.status)}</Badge>
              <Badge tone="io">{gateKindLabel(gate.kind)}</Badge>
              <span class="mono-id">{gate.gateId}</span>
            </div>
            <span class="time">{formatInboxTimestamp(gate.decidedAt ?? gate.createdAt)}</span>
          </div>

          <p class="prompt">{gate.prompt}</p>

          {#if gate.status === "pending"}
            <GateAnswerActions
              {gate}
              workItemVersion={workItemVersions[gate.workItemId]}
            />
          {:else if gate.options && gate.options.length > 0}
            <div class="options" aria-label="Gate options">
              {#each gate.options as opt (opt)}
                <span class="opt-pill">{opt}</span>
              {/each}
            </div>
          {/if}

          {#if resolution}
            <p class="resolution">{resolution}</p>
          {/if}

          <div class="meta">
            {#if onSelectWorkItem}
              <button
                type="button"
                class="meta-link"
                onclick={() => onSelectWorkItem(gate.workItemId)}
              >
                <Icon name="inbox" size="sm" />
                <span>Work item {gate.workItemId}</span>
              </button>
            {:else}
              <span class="mono-id">Work item {gate.workItemId}</span>
            {/if}
            {#if gate.runId}
              <a class="meta-link" href="/run/{encodeURIComponent(gate.runId)}">
                <Icon name="external" size="sm" />
                <span>Run {gate.runId}</span>
              </a>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .panel-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .panel-head h2 {
    margin: 0;
    font-size: var(--cortex-t-md);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 16px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
  }
  .card-pending {
    border-left: 3px solid var(--cortex-warn);
  }
  .row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .mono-id {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .time {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .prompt {
    margin: 0;
    font-size: var(--cortex-t-sm);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text);
  }
  .options {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .opt-pill {
    padding: 2px 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .resolution {
    margin: 0;
    padding: 6px 10px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-2);
  }
  .meta {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .meta-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-accent);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    text-decoration: none;
    cursor: pointer;
  }
  .meta-link:hover {
    text-decoration: underline;
  }
</style>
