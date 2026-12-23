<script lang="ts">
  /**
   * Worker tree sub-list rendered beneath a configured Autonomic's `Home Chat`
   * row inside `AutonomicsSidebarList.svelte`.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    compactModelBadge,
    DEFAULT_VISIBLE_COMPLETED_WORKERS,
    isWorkerClearable,
    workerStatusLabel,
    type BotWorkerRecord,
  } from "$lib/bot-workers.js";

  interface Props {
    botId: string;
    isSelectedBot: boolean;
    selectedWorkerId: string | null;
    visibleWorkers: readonly BotWorkerRecord[];
    hiddenCount: number;
    completedCount: number;
    showAllOlder: boolean;
    busyWorkerId: string | null;
    onSelectWorker: (botId: string, workerId: string) => void;
    onArchiveWorker: (event: MouseEvent, botId: string, worker: BotWorkerRecord) => void;
    onToggleShowOlder: (event: MouseEvent, botId: string) => void;
  }

  let {
    botId,
    isSelectedBot,
    selectedWorkerId,
    visibleWorkers,
    hiddenCount,
    completedCount,
    showAllOlder,
    busyWorkerId,
    onSelectWorker,
    onArchiveWorker,
    onToggleShowOlder,
  }: Props = $props();
</script>

<ul class="worker-list" data-testid="sidebar-worker-list-{botId}">
  {#each visibleWorkers as worker (worker.id)}
    {@const workerActive = isSelectedBot && (selectedWorkerId === worker.id || selectedWorkerId === worker.slug)}
    {@const badge = compactModelBadge(worker.provider, worker.model)}
    {@const canArchive = isWorkerClearable(worker)}
    <li class="worker-item">
      <a
        class="worker-row"
        class:active={workerActive}
        href="/autonomics?agentId={encodeURIComponent(botId)}&workerId={encodeURIComponent(worker.id)}"
        data-testid="sidebar-worker-row-{worker.slug}"
        use:tooltip={`${worker.name} (${worker.slug}) · ${workerStatusLabel(worker.status)} · ${worker.provider}${worker.model ? `/${worker.model}` : ""}`}
        onclick={() => onSelectWorker(botId, worker.id)}
      >
        <span
          class="worker-dot"
          class:w-running={worker.status === "running"}
          class:w-waiting={worker.status === "waiting"}
          class:w-completed={worker.status === "completed"}
          class:w-failed={worker.status === "failed"}
          aria-hidden="true"
        ></span>
        <span class="worker-slug">{worker.name || worker.slug}</span>
        <span class="worker-model">{badge}</span>
      </a>
      {#if canArchive}
        <button
          type="button"
          class="worker-dismiss-btn"
          disabled={busyWorkerId === worker.id}
          aria-label={`Archive worker ${worker.name || worker.slug}`}
          data-testid="sidebar-archive-worker-{worker.slug}"
          use:tooltip={"Archive worker"}
          onclick={(e) => onArchiveWorker(e, botId, worker)}
        >
          <Icon name="x" size="sm" />
        </button>
      {/if}
    </li>
  {/each}
</ul>
{#if hiddenCount > 0}
  <button
    type="button"
    class="show-older-btn"
    data-testid="sidebar-show-older-{botId}"
    onclick={(e) => onToggleShowOlder(e, botId)}
  >
    Show {hiddenCount} older
  </button>
{:else if showAllOlder && completedCount > DEFAULT_VISIBLE_COMPLETED_WORKERS}
  <button
    type="button"
    class="show-older-btn"
    data-testid="sidebar-show-fewer-{botId}"
    onclick={(e) => onToggleShowOlder(e, botId)}
  >
    Show fewer
  </button>
{/if}

<style>
  .worker-list {
    list-style: none;
    margin: 1px 0 2px 10px;
    padding: 0 0 0 10px;
    border-left: 1px solid var(--cortex-line);
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .worker-item {
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .worker-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    padding: 4px 8px;
    border-radius: var(--cortex-r-ctl);
    color: var(--cortex-text-2);
    text-decoration: none;
    font-size: var(--cortex-t-xs);
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .worker-row:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .worker-row.active {
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
    font-weight: 500;
    box-shadow: inset 2px 0 0 var(--cortex-accent);
  }
  .worker-row:focus-visible,
  .worker-dismiss-btn:focus-visible,
  .show-older-btn:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .worker-dismiss-btn {
    position: absolute;
    right: 3px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    padding: 0;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-3);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .worker-item:hover .worker-dismiss-btn,
  .worker-item:focus-within .worker-dismiss-btn {
    opacity: 1;
    pointer-events: auto;
  }
  .worker-dismiss-btn:hover:not(:disabled) {
    color: var(--cortex-text);
    background: var(--cortex-surface-3, var(--cortex-line));
  }
  .show-older-btn {
    align-self: flex-start;
    margin: 2px 0 2px 20px;
    padding: 2px 6px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-3);
    font-size: 11px;
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .show-older-btn:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
  }
  .worker-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--cortex-text-3);
  }
  .worker-dot.w-running {
    background: var(--cortex-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--cortex-accent) 28%, transparent);
    animation: worker-pulse 1.8s ease-in-out infinite;
  }
  @keyframes worker-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.55; transform: scale(0.86); }
  }
  .worker-dot.w-waiting {
    background: var(--cortex-warn);
  }
  .worker-dot.w-completed {
    background: var(--cortex-ok);
  }
  .worker-dot.w-failed {
    background: var(--cortex-bad);
  }
  .worker-slug {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .worker-model {
    flex-shrink: 0;
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
    max-width: 78px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (prefers-reduced-motion: reduce) {
    .worker-row {
      transition: none;
    }
    .worker-dot.w-running {
      animation: none;
    }
  }
</style>
