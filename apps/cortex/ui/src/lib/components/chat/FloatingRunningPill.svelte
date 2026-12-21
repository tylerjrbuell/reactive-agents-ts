<script lang="ts">
  /**
   * Orca-style floating `N running ^` pill + worker popover anchored right above
   * the chat composer. Shows active & recent subagent workers, autonomous runs,
   * and delegation legs with status dot, worker name, elapsed time, and live
   * latest tool/step summary. Clicking a worker jumps straight into its drill-in
   * chat; clicking a run/leg opens it in the unified Inspector.
   */
  import { getContext, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    floatingRunningSummary,
    type FloatingWorkerPopoverRow,
  } from "$lib/floating-running-pill.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
  } from "$lib/stores/inspector-host.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import type { BotWorkerRecord } from "$lib/bot-workers.js";

  interface BotSubAgentNavigator {
    readonly getBotId: () => string;
    readonly getWorkers: () => readonly BotWorkerRecord[];
    readonly openWorker: (workerId: string) => void;
  }

  const botNav = getContext<BotSubAgentNavigator | undefined>("botSubAgentNavigator");
  const botCtx = $derived($botWorkspaceInspectorContext);
  const chat = $derived($chatStore);

  let open = $state(false);
  let now = $state(Date.now());
  let rootEl = $state<HTMLDivElement | null>(null);

  const liveSubAgents = $derived(
    chat.activeTurns.flatMap((t) => t.subAgents ?? []),
  );
  const workers = $derived<readonly BotWorkerRecord[]>(
    botNav ? botNav.getWorkers() : (botCtx?.entry.workers ?? []),
  );

  const summary = $derived(
    floatingRunningSummary({
      autonomousRuns: botCtx?.autonomousRuns ?? [],
      delegationBatches: botCtx?.delegationBatches ?? [],
      workers,
      subAgents: liveSubAgents,
      activeWorkerWaits: botCtx?.entry.activeWorkerWaits ?? [],
      now,
    }),
  );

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

  // Close popover if all rows disappear (e.g. bot switch with no workers).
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
    if (t.kind === "run") {
      inspectedDelegation.set(null);
      inspectedAutonomousRun.set(t.run);
    } else {
      inspectedAutonomousRun.set(null);
      inspectedDelegation.set({ batch: t.batch, selectedLegId: t.legId });
    }
    requestedBotRightTab.set("inspector");
    botInboxStore.setInspectorOpen(true);
  }
</script>

{#if summary.visible}
  <div class="floating-pill-wrap" bind:this={rootEl}>
    {#if open}
      <div
        class="worker-popover"
        role="dialog"
        aria-label="Active and recent workers"
        data-testid="floating-worker-popover"
      >
        <div class="pop-head">
          <span class="pop-title">
            <Icon name="agents" size="sm" />
            <span>Workers &amp; runs</span>
          </span>
          <span class="pop-count">{summary.rows.length}</span>
        </div>
        <ul class="pop-list">
          {#each summary.rows as row (row.id)}
            <li>
              <button
                type="button"
                class="pop-row"
                data-testid="floating-worker-row-{row.id}"
                data-kind={row.kind}
                onclick={() => handleSelectRow(row)}
              >
                <span class="pop-dot">
                  <Status tone={row.tone} label={String(row.status)} dotOnly />
                </span>
                <span class="pop-main">
                  <span class="pop-top">
                    <span class="pop-name" use:tooltip={row.name}>{row.name}</span>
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
      </div>
    {/if}

    <button
      type="button"
      class="running-pill"
      class:open
      data-testid="floating-running-pill"
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label="{summary.label}. Toggle active workers popover"
      use:tooltip={"Show active & recent subagent workers"}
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
    width: min(380px, calc(100vw - 32px));
    max-height: 280px;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    box-shadow: 0 12px 32px rgb(0 0 0 / 0.28);
    overflow: hidden;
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
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .pop-list {
    list-style: none;
    margin: 0;
    padding: 4px;
    overflow-y: auto;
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
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
    flex: none;
  }
  .pop-summary {
    font-size: var(--cortex-t-2xs);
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
    font-size: var(--cortex-t-2xs);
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
