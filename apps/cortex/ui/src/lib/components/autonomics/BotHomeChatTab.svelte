<script lang="ts">
  /**
   * Dedicated 1:1 Home Chat tab for a selected Bot (Issue #470, Slice A).
   *
   * - Lazily provisions / loads the Bot's canonical `homeSessionId` via
   *   `GET /api/autonomics/:id/home-chat`.
   * - Surfaces inline pending `DecisionGate` approval cards and compact
   *   inline Autonomous Run Cards (each with an `Inspect` button opening the
   *   single unified right-side Inspector drawer).
   * - Mounts the shared `ChatPanel` bound to `homeSessionId` so chatting
   *   uses that Bot's exact `AgentConfig`, memory, posture, and triggers.
   */
  import { untrack } from "svelte";
  import ChatPanel from "$lib/components/ChatPanel.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import GateAnswerActions from "$lib/components/bot-inbox/GateAnswerActions.svelte";
  import AutonomousRunCard from "$lib/components/autonomics/AutonomousRunCard.svelte";
  import FleetDelegationCard from "$lib/components/autonomics/FleetDelegationCard.svelte";
  import {
    fetchBotHomeChat,
    type BotAutonomousRunCard,
  } from "$lib/bot-home-chat.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";
  import {
    formatInboxTimestamp,
    gateKindLabel,
    type BotInboxDecisionGate,
  } from "$lib/bot-inbox.js";
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { inspectedAutonomousRun, inspectedDelegation } from "$lib/stores/inspector-host.js";

  interface Props {
    entry: AutonomicEntry;
    pendingGates: readonly BotInboxDecisionGate[];
    workItemVersions: Readonly<Record<string, number>>;
    refreshToken?: number;
  }

  let {
    entry,
    pendingGates,
    workItemVersions,
    refreshToken = 0,
  }: Props = $props();

  const chat = $derived($chatStore);

  let loading = $state(true);
  let loadError = $state("");
  let homeSessionId = $state<string | null>(null);
  let autonomousRuns = $state<readonly BotAutonomousRunCard[]>([]);
  let delegationBatches = $state<readonly FleetDelegationBatch[]>([]);
  let runsExpanded = $state(true);
  let loadSeq = 0;

  async function loadHomeChat(botId: string): Promise<void> {
    const seq = ++loadSeq;
    loading = true;
    loadError = "";
    const res = await fetchBotHomeChat(botId);
    if (seq !== loadSeq) return;
    if (!res.ok) {
      loading = false;
      loadError = res.error;
      return;
    }
    homeSessionId = res.data.homeSessionId;
    autonomousRuns = res.data.autonomousRuns;
    delegationBatches = res.data.delegationBatches ?? [];
    loading = false;

    // Ensure chatStore has the session in its list and selects it cleanly.
    await chatStore.loadSessions().catch(() => {
      // ignore transient network errors; selectSession still fetches directly
    });
    if (seq !== loadSeq) return;
    await chatStore.selectSession(res.data.homeSessionId);
  }

  $effect(() => {
    const botId = entry.id;
    const configured = entry.configured;
    const _token = refreshToken;
    void _token;
    untrack(() => {
      if (!configured) {
        loading = false;
        homeSessionId = null;
        autonomousRuns = [];
        delegationBatches = [];
        return;
      }
      void loadHomeChat(botId);
    });
  });

  function handleInspectRun(run: BotAutonomousRunCard): void {
    inspectedAutonomousRun.set(run);
    botInboxStore.setInspectorOpen(true);
  }

  function handleInspectDelegation(batch: FleetDelegationBatch, legId: string | null): void {
    inspectedDelegation.set({ batch, selectedLegId: legId });
    botInboxStore.setInspectorOpen(true);
  }
</script>

<div class="home-chat-tab" data-testid="bot-home-chat-tab" data-home-session-id={homeSessionId ?? ""}>
  {#if pendingGates.length > 0 || delegationBatches.length > 0 || autonomousRuns.length > 0}
    <section class="activity-strip" aria-label="Autonomous activity and approvals">
      {#if delegationBatches.length > 0}
        <div class="strip-group" data-testid="home-chat-delegations">
          <div class="strip-head">
            <span class="strip-title">Team delegations</span>
            <Badge tone="accent" data>{delegationBatches.length}</Badge>
          </div>
          <div class="strip-list">
            {#each delegationBatches.slice(0, 3) as batch (batch.batchId)}
              <FleetDelegationCard {batch} onInspectLeg={handleInspectDelegation} />
            {/each}
          </div>
        </div>
      {/if}
      {#if pendingGates.length > 0}
        <div class="strip-group" data-testid="home-chat-gates">
          <div class="strip-head">
            <span class="strip-title">Pending approvals</span>
            <Badge tone="warn" data>{pendingGates.length}</Badge>
          </div>
          <div class="strip-list">
            {#each pendingGates as gate (gate.gateId)}
              <article class="inline-gate-card" data-testid="home-chat-gate-{gate.gateId}">
                <div class="gate-top">
                  <div class="gate-badges">
                    <Badge tone="warn">{gateKindLabel(gate.kind)}</Badge>
                    <span class="gate-mono">{gate.gateId}</span>
                  </div>
                  <span class="gate-mono">{formatInboxTimestamp(gate.createdAt)}</span>
                </div>
                <p class="gate-prompt">{gate.prompt}</p>
                <GateAnswerActions {gate} workItemVersion={workItemVersions[gate.workItemId]} compact />
              </article>
            {/each}
          </div>
        </div>
      {/if}

      {#if autonomousRuns.length > 0}
        <div class="strip-group" data-testid="home-chat-runs">
          <div class="strip-head">
            <button
              type="button"
              class="strip-toggle"
              aria-expanded={runsExpanded}
              onclick={() => { runsExpanded = !runsExpanded; }}
            >
              <Icon name={runsExpanded ? "down" : "chevron"} size="sm" />
              <span class="strip-title">Recent autonomous runs</span>
              <span class="strip-count">{autonomousRuns.length}</span>
            </button>
          </div>
          {#if runsExpanded}
            <div class="strip-list">
              {#each autonomousRuns.slice(0, 4) as run (run.runId)}
                <AutonomousRunCard {run} onInspect={handleInspectRun} />
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </section>
  {/if}

  <div class="chat-host">
    {#if !entry.configured}
      <div class="home-state">
        <p class="state-copy">
          This agent is an external RunLedger entry without a saved Cortex Bot manifest.
          Create a configured Bot to enable its dedicated Home Chat.
        </p>
      </div>
    {:else if loadError}
      <div class="home-state" role="alert">
        <Icon name="alert" size="sm" />
        <p class="state-copy">{loadError}</p>
        <Button size="sm" variant="default" icon="retry" onclick={() => void loadHomeChat(entry.id)}>
          Retry
        </Button>
      </div>
    {:else if loading || !homeSessionId}
      <div class="home-state">
        <p class="state-copy">Opening {entry.name || entry.id} Home Chat…</p>
      </div>
    {:else}
      {#key homeSessionId}
        <ChatPanel
          sessionId={homeSessionId}
          turns={chat.activeSessionId === homeSessionId ? chat.activeTurns : []}
          totals={chat.activeSessionId === homeSessionId ? chat.activeTotals : undefined}
          todo={chat.activeSessionId === homeSessionId ? chat.activeTodo : []}
          documentFailures={chat.activeSessionId === homeSessionId ? chat.activeDocumentFailures : []}
          sending={chat.activeSessionId === homeSessionId ? chat.sending : false}
          error={chat.activeSessionId === homeSessionId ? chat.error : null}
        />
      {/key}
    {/if}
  </div>
</div>

<style>
  .home-chat-tab {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .activity-strip {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 24px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    max-height: 240px;
    overflow-y: auto;
    flex-shrink: 0;
  }
  .strip-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .strip-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .strip-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-text-2);
    cursor: pointer;
    font: inherit;
  }
  .strip-toggle:hover {
    color: var(--cortex-text);
  }
  .strip-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .strip-count {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .strip-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .inline-gate-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-left: 3px solid var(--cortex-warn);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-canvas);
  }
  .gate-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .gate-badges {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .gate-mono {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .gate-prompt {
    margin: 0;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text);
    line-height: 1.45;
  }
  .chat-host {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .home-state {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    flex: 1 1 auto;
    padding: 32px 24px;
    color: var(--cortex-text-2);
  }
  .state-copy {
    margin: 0;
    font-size: var(--cortex-t-sm);
    color: var(--cortex-text-2);
    max-width: 480px;
    text-align: center;
  }
  @media (max-width: 680px) {
    .activity-strip {
      padding: 10px 14px;
    }
  }
</style>
