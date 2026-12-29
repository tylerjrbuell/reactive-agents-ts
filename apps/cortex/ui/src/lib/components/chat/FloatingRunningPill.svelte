<script lang="ts">
  /**
   * Orca-style floating `N running ^` pill + unified popover anchored right above
   * the chat composer in BOTH regular Cortex Chat and Autonomic Home Chat.
   *
   * Renders two crisp sections separated by a hairline divider when both exist:
   *   1. Agents (active & recent subagent workers, standalone chat subagents,
   *      autonomous runs, and delegation legs)
   *   2. Background processes (live status dot, elapsed time / exit code,
   *      inline expandable log tail viewer, and Stop control)
   */
  import { getContext, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import FloatingProcessRow from "$lib/components/chat/FloatingProcessRow.svelte";
  import SubAgentSessionSheet, { type DrilledAgentTarget } from "$lib/components/chat/SubAgentSessionSheet.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import {
    floatingRunningSummary,
    mergeLiveTurnApprovals,
    steerDrilledAgent,
    steerAutonomousRun,
    type FloatingWorkerPopoverRow,
    type SteerDrilledResult,
  } from "$lib/floating-running-pill.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
  } from "$lib/stores/inspector-host.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { chatSteering } from "$lib/stores/chat-steering.js";
  import { pendingApprovals } from "$lib/stores/approval-watcher.js";
  import { canonicalRunsStore, resolveCanonicalAutonomousRun } from "$lib/stores/canonical-runs.js";
  import { backgroundProcesses } from "$lib/stores/process-watcher.js";
  import { syntheticSubAgentsFromToolCalls } from "$lib/spawn-agent-pill.js";
  import { collapseContinuedWorkers, type BotWorkerRecord } from "$lib/bot-workers.js";
  import { collapseSubAgentLineage } from "$lib/sub-agent-view.js";
  import type { LiveApproval } from "$lib/chat-live-approval.js";
  import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import { requestedRunDrill } from "$lib/stores/run-drill.js";

  interface BotSubAgentNavigator {
    readonly getBotId: () => string;
    readonly getWorkers: () => readonly BotWorkerRecord[];
    readonly openWorker: (workerId: string) => void;
  }

  const botNav = getContext<BotSubAgentNavigator | undefined>("botSubAgentNavigator");
  const botCtx = $derived($botWorkspaceInspectorContext);
  const chat = $derived($chatStore);
  const steeringBySession = $derived($chatSteering);
  const processes = $derived($backgroundProcesses);
  const approvals = $derived(
    mergeLiveTurnApprovals(
      $pendingApprovals,
      chat.activeTurns.map((t) => t.liveApproval),
      chat.activeSessionId,
    ),
  );
  const canonicalRuns = $derived($canonicalRunsStore);

  let open = $state(false);
  let now = $state(Date.now());
  let rootEl = $state<HTMLDivElement | null>(null);
  let drilledKey = $state<{ readonly kind: "subagent"; readonly key: string } | { readonly kind: "run"; readonly runId: string } | null>(null);

  const liveSubAgents = $derived.by(() =>
    collapseSubAgentLineage(
      chat.activeTurns.flatMap((t) => [
        ...(t.subAgents ?? []),
        ...syntheticSubAgentsFromToolCalls(t.toolCalls, t.subAgents),
      ]),
    ),
  );
  const workers = $derived<readonly BotWorkerRecord[]>(
    collapseContinuedWorkers(botNav ? botNav.getWorkers() : (botCtx?.entry.workers ?? [])),
  );

  const summary = $derived(
    floatingRunningSummary({
      autonomousRuns: botCtx?.autonomousRuns ?? [],
      delegationBatches: botCtx?.delegationBatches ?? [],
      workers,
      subAgents: liveSubAgents,
      activeWorkerWaits: botCtx?.entry.activeWorkerWaits ?? [],
      processes,
      pendingApprovals: approvals,
      canonicalRuns,
      now,
    }),
  );

  const drilledTarget = $derived.by<DrilledAgentTarget | null>(() => {
    const dk = drilledKey;
    if (!dk) return null;
    if (dk.kind === "subagent") {
      const sa = liveSubAgents.find((a) => a.key === dk.key);
      return sa ? { kind: "subagent", agent: sa } : null;
    }
    const run = (botCtx?.autonomousRuns ?? []).find((r) => r.runId === dk.runId);
    // A run named by a report card may not be in the bot's recent-run list: open it by id; its real status comes from the hydrated events.
    return { kind: "run", run: resolveCanonicalAutonomousRun(run ?? stubRunCard(dk.runId, botCtx?.botId ?? ""), canonicalRuns) };
  });

  // "Inspect run" on an agent-message card (or anywhere else) asks this host to open the run's sheet.
  $effect(() => {
    const requested = $requestedRunDrill;
    if (requested === null) return;
    drilledKey = { kind: "run", runId: requested };
    requestedRunDrill.set(null);
  });

  function stubRunCard(runId: string, agentId: string): BotAutonomousRunCard {
    return {
      runId,
      agentId,
      status: "unknown",
      ending: null,
      startedAt: 0,
      completedAt: null,
      durationMs: null,
      tokensUsed: 0,
      costUsd: 0,
      costComplete: false,
      provider: null,
      model: null,
      triggerLabel: `Run ${runId.slice(0, 12)}`,
      triggerKind: null,
      summary: "",
    };
  }

  const drilledApprovals = $derived.by<readonly LiveApproval[]>(() => {
    const dt = drilledTarget;
    if (!dt) return [];
    if (dt.kind === "subagent") {
      return approvals.filter((a) => a.subAgent === dt.agent.name);
    }
    return approvals.filter((a) => a.runId === dt.run.runId);
  });

  // Tick elapsed timer only while at least one row is running and popover is open.
  onMount(() => {
    const timer = setInterval(() => {
      if (open && summary.runningCount > 0) now = Date.now();
    }, 1000);
    const onDocClick = (e: MouseEvent) => {
      if (!open || !rootEl) return;
      if (e.target instanceof Node && !rootEl.contains(e.target)) {
        open = false;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (open && e.key === "Escape") open = false;
    };
    window.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey);
    return () => {
      clearInterval(timer);
      window.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  });

  // Close popover if all rows disappear (e.g. bot switch with no workers or processes).
  $effect(() => {
    if (!summary.visible && open) open = false;
  });

  function togglePopover(): void {
    now = Date.now();
    open = !open;
  }

  function handleSelectRow(row: FloatingWorkerPopoverRow): void {
    open = false;
    const t = row.target;
    if (t.kind === "worker") {
      if (botNav) {
        botNav.openWorker(t.workerId);
        return;
      }
      if (botCtx?.onOpenWorker) {
        botCtx.onOpenWorker(t.workerId);
        return;
      }
      if (botCtx?.botId) {
        void goto(
          `/autonomics?agentId=${encodeURIComponent(botCtx.botId)}&workerId=${encodeURIComponent(t.workerId)}`,
        );
      }
      return;
    }
    if (t.kind === "subagent") {
      drilledKey = { kind: "subagent", key: t.key };
      return;
    }
    if (t.kind === "run") {
      drilledKey = { kind: "run", runId: t.run.runId };
      return;
    }
    inspectedAutonomousRun.set(null);
    inspectedDelegation.set({ batch: t.batch, selectedLegId: t.legId });
    requestedBotRightTab.set("inspector");
    botInboxStore.setInspectorOpen(true);
  }

  function openInspectorForDrilled(): void {
    const dt = drilledTarget;
    if (!dt) return;
    if (dt.kind === "run") {
      inspectedDelegation.set(null);
      inspectedAutonomousRun.set(dt.run);
      requestedBotRightTab.set("inspector");
    }
    botInboxStore.setInspectorOpen(true);
  }

  async function steerDrilled(message: string): Promise<SteerDrilledResult> {
    const dt = drilledTarget;
    if (dt?.kind === "run") return steerAutonomousRun({ runId: dt.run.runId, message });
    const sid = chat.activeSessionId;
    if (!sid) return { ok: false, error: "No active chat session to steer." };
    return steerDrilledAgent({
      sessionId: sid,
      message,
      sending: chat.sending,
      runId: steeringBySession[sid]?.runId,
      subAgentName: dt?.kind === "subagent" ? dt.agent.name : undefined,
      sendMessage: (text) => chatStore.sendMessage(text),
    });
  }

  async function stopDrilled(): Promise<void> {
    const dt = drilledTarget;
    if (!dt) return;
    if (dt.kind === "run") {
      await fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(dt.run.runId)}/stop`, {
        method: "POST",
      }).catch(() => undefined);
      return;
    }
    await chatStore.stop();
  }
</script>

{#if summary.visible}
  <div class="floating-pill-wrap" bind:this={rootEl}>
    {#if open}
      <div
        class="worker-popover"
        role="dialog"
        aria-label="Active agents and background processes"
        data-testid="floating-worker-popover"
      >
        <div class="pop-scroll">
          {#if summary.agentRows.length > 0}
            <section class="pop-section" data-testid="floating-popover-agents-section">
              <div class="pop-head">
                <span class="pop-title">
                  <Icon name="agents" size="sm" />
                  <span>Agents</span>
                </span>
                <span class="pop-count">{summary.agentRows.length}</span>
              </div>
              <ul class="pop-list">
                {#each summary.agentRows as row (row.id)}
                  <li data-testid="floating-worker-row-{row.id}">
                    <button
                      type="button"
                      class="pop-row"
                      data-testid="floating-process-row"
                      data-row-id={row.id}
                      data-kind={row.kind}
                      onclick={() => handleSelectRow(row)}
                    >
                      <span class="pop-dot">
                        <Status tone={row.tone} label={String(row.status)} dotOnly />
                      </span>
                      <span class="pop-main">
                        <span class="pop-top">
                          <span class="pop-name" use:tooltip={row.name}>{row.name}</span>
                          {#if row.needsApproval}
                            <span data-testid="floating-row-approval-badge"><Badge tone="warn">Needs approval</Badge></span>
                          {/if}
                          {#if row.tokensLabel}
                            <span class="pop-elapsed">{row.tokensLabel}</span>
                          {/if}
                          <span class="pop-elapsed">{row.elapsedLabel}</span>
                        </span>
                        <span class="pop-summary" use:tooltip={row.summary}>{row.summary}</span>
                      </span>
                      <span class="pop-chev" aria-hidden="true">
                        <Icon name="chevron" size="sm" />
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
            </section>
          {/if}

          {#if summary.hasBothSections}
            <div class="pop-divider" role="separator" data-testid="floating-popover-divider"></div>
          {/if}

          {#if summary.processRows.length > 0}
            <section class="pop-section" data-testid="floating-popover-processes-section">
              <div class="pop-head">
                <span class="pop-title">
                  <Icon name="tool" size="sm" />
                  <span>Background processes</span>
                </span>
                <span class="pop-count">{summary.processRows.length}</span>
              </div>
              <ul class="pop-list">
                {#each summary.processRows as proc (proc.id)}
                  <FloatingProcessRow row={proc} />
                {/each}
              </ul>
            </section>
          {/if}
        </div>
      </div>
    {/if}

    <button
      type="button"
      class="running-pill"
      class:open
      data-testid="floating-running-pill"
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label="{summary.label}. Toggle active agents and background processes popover"
      use:tooltip={"Show active agents & background processes"}
      onclick={togglePopover}
    >
      <span class="live-dot" class:idle={summary.runningCount === 0} aria-hidden="true"></span>
      <span class="pill-text">{summary.label}</span>
      <span class="pill-chev" class:flipped={open} aria-hidden="true">
        <Icon name="chevron-up" size="sm" />
      </span>
    </button>
  </div>
{/if}

{#if drilledTarget}
  <SubAgentSessionSheet
    target={drilledTarget}
    pendingApprovals={drilledApprovals}
    onClose={() => (drilledKey = null)}
    onOpenInspector={openInspectorForDrilled}
    onSteer={steerDrilled}
    onStop={stopDrilled}
  />
{/if}

<style>
  .floating-pill-wrap {
    position: relative;
    display: flex;
    justify-content: center;
    padding-bottom: 6px;
    pointer-events: none;
    z-index: 20;
  }
  .worker-popover {
    pointer-events: auto;
    position: absolute;
    bottom: calc(100% + 4px);
    left: 50%;
    transform: translateX(-50%);
    width: min(440px, calc(100vw - 32px));
    max-height: 380px;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    box-shadow: 0 12px 32px rgb(0 0 0 / 0.28);
    overflow: hidden;
  }
  .pop-scroll {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
  }
  .pop-section {
    display: flex;
    flex-direction: column;
  }
  .pop-divider {
    height: 1px;
    background: var(--cortex-line-strong);
    flex: none;
  }
  .pop-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .pop-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .pop-count {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .pop-list {
    list-style: none;
    margin: 0;
    padding: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .pop-row {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 9px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: inherit;
    font-family: var(--cortex-font-ui);
    text-align: left;
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease;
  }
  .pop-row:hover {
    background: var(--cortex-surface-2);
  }
  .pop-row:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .pop-dot {
    display: inline-flex;
    align-items: center;
    flex: none;
  }
  .pop-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .pop-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .pop-name {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pop-elapsed {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
    flex: none;
  }
  .pop-summary {
    font-size: 11px;
    color: var(--cortex-text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pop-chev {
    display: inline-flex;
    color: var(--cortex-text-3);
    flex: none;
  }
  .running-pill {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 11px 0 9px;
    border: 1px solid var(--cortex-line-strong);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.16);
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease;
  }
  .running-pill:hover,
  .running-pill.open {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    border-color: var(--cortex-line-strong);
  }
  .running-pill:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  .live-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--cortex-warn);
    flex-shrink: 0;
  }
  .live-dot.idle {
    background: var(--cortex-ok);
  }
  .pill-text {
    white-space: nowrap;
  }
  .pill-chev {
    display: inline-flex;
    transition: transform var(--cortex-d-fast) ease;
  }
  .pill-chev.flipped {
    transform: rotate(180deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .running-pill,
    .pop-row,
    .pill-chev {
      transition: none;
    }
  }
</style>
