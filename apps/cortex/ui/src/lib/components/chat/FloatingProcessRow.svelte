<script lang="ts">
  /**
   * Single background process row inside the unified FloatingRunningPill popover.
   * Displays live status dot, label/command summary, elapsed duration or exit code,
   * an inline expandable log tail viewer (`GET /api/processes/:id/output`), and a
   * clean Stop action (`POST /api/processes/:id/stop`) for running processes.
   */
  import Icon from "$lib/components/kit/Icon.svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import type { FloatingProcessPopoverRow } from "$lib/floating-running-pill.js";
  import {
    fetchProcessOutput,
    stopBackgroundProcess,
    type BackgroundProcessOutputWire,
  } from "$lib/stores/process-watcher.js";
  import { toast } from "$lib/stores/toast-store.js";

  interface Props {
    row: FloatingProcessPopoverRow;
  }

  let { row }: Props = $props();

  let logsOpen = $state(false);
  let loadingLogs = $state(false);
  let stopping = $state(false);
  let output = $state<BackgroundProcessOutputWire | null>(null);
  let logError = $state<string | null>(null);

  async function loadOutput(): Promise<void> {
    loadingLogs = true;
    logError = null;
    const res = await fetchProcessOutput(row.id, 100);
    loadingLogs = false;
    if (!res) {
      logError = "Unable to load process output";
      return;
    }
    output = res;
  }

  async function toggleLogs(): Promise<void> {
    logsOpen = !logsOpen;
    if (logsOpen) {
      await loadOutput();
    }
  }

  async function handleStop(): Promise<void> {
    if (stopping || !row.canStop) return;
    stopping = true;
    const res = await stopBackgroundProcess(row.id);
    stopping = false;
    if (!res.ok) {
      toast.error("Stop process failed", res.error ?? "Could not stop process");
    } else {
      toast.success("Process stopped", row.label);
      if (logsOpen) void loadOutput();
    }
  }
</script>

<li class="proc-item" data-testid="floating-process-row-{row.id}" data-status={row.status}>
  <div class="proc-row" data-testid="floating-process-row">
    <span class="proc-dot">
      <Status tone={row.tone} label={row.status} dotOnly />
    </span>
    <div class="proc-main">
      <div class="proc-top">
        <span class="proc-label" use:tooltip={row.label}>{row.label}</span>
        <span class="proc-meta">
          {#if !row.active && row.exitCode !== undefined}
            <span
              class="proc-exit"
              class:ok={row.exitCode === 0}
              class:bad={row.exitCode !== 0}
              data-testid="process-exit-code-{row.id}"
            >
              exit {row.exitCode}
            </span>
          {/if}
          <span class="proc-elapsed">{row.elapsedLabel}</span>
        </span>
      </div>
      <span class="proc-cmd" use:tooltip={row.command}>{row.command}</span>
    </div>
    <div class="proc-actions">
      <button
        type="button"
        class="proc-btn"
        class:active={logsOpen}
        data-testid="process-logs-toggle-{row.id}"
        aria-expanded={logsOpen}
        aria-label="{logsOpen ? 'Hide' : 'Show'} logs for {row.label}"
        use:tooltip={logsOpen ? "Hide output tail" : "View output tail"}
        onclick={toggleLogs}
      >
        Logs
      </button>
      {#if row.active && row.canStop}
        <button
          type="button"
          class="proc-btn proc-stop"
          data-testid="process-stop-btn-{row.id}"
          disabled={stopping}
          aria-label="Stop {row.label}"
          use:tooltip={"Stop background process"}
          onclick={handleStop}
        >
          {stopping ? "Stopping…" : "Stop"}
        </button>
      {/if}
    </div>
  </div>

  {#if logsOpen}
    <div class="proc-logs" data-testid="process-log-viewer-{row.id}">
      <div class="proc-logs-bar">
        <span class="proc-logs-title">
          Output tail
          {#if output?.truncated}
            <span class="proc-trunc">(bounded)</span>
          {/if}
        </span>
        <button
          type="button"
          class="proc-refresh"
          disabled={loadingLogs}
          aria-label="Refresh logs for {row.label}"
          onclick={() => void loadOutput()}
        >
          <Icon name="retry" size="sm" />
          <span>{loadingLogs ? "Loading…" : "Refresh"}</span>
        </button>
      </div>
      {#if logError}
        <p class="proc-log-empty">{logError}</p>
      {:else if loadingLogs && !output}
        <p class="proc-log-empty">Loading output…</p>
      {:else if output && output.tail.trim().length > 0}
        <pre class="proc-log-pre">{output.tail}</pre>
      {:else}
        <p class="proc-log-empty">No output recorded yet.</p>
      {/if}
    </div>
  {/if}
</li>

<style>
  .proc-item {
    display: flex;
    flex-direction: column;
    border-radius: var(--cortex-r-ctl);
  }
  .proc-row {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 9px;
    border-radius: var(--cortex-r-ctl);
    transition: background var(--cortex-d-fast) ease;
  }
  .proc-row:hover {
    background: var(--cortex-surface-2);
  }
  .proc-dot {
    display: inline-flex;
    align-items: center;
    flex: none;
  }
  .proc-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .proc-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .proc-label {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .proc-meta {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
  }
  .proc-exit {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    padding: 0 5px;
    border-radius: 4px;
    border: 1px solid var(--cortex-line);
    color: var(--cortex-text-2);
    background: var(--cortex-surface-2);
  }
  .proc-exit.ok {
    color: var(--cortex-ok);
    border-color: color-mix(in srgb, var(--cortex-ok) 35%, transparent);
  }
  .proc-exit.bad {
    color: var(--cortex-bad);
    border-color: color-mix(in srgb, var(--cortex-bad) 35%, transparent);
  }
  .proc-elapsed {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .proc-cmd {
    font-family: var(--cortex-font-data);
    font-size: 11px;
    color: var(--cortex-text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .proc-actions {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  .proc-btn {
    height: 22px;
    padding: 0 7px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease, border-color var(--cortex-d-fast) ease;
  }
  .proc-btn:hover:not(:disabled),
  .proc-btn.active {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    border-color: var(--cortex-line-strong);
  }
  .proc-btn.proc-stop {
    color: var(--cortex-bad);
    border-color: color-mix(in srgb, var(--cortex-bad) 35%, transparent);
  }
  .proc-btn.proc-stop:hover:not(:disabled) {
    background: color-mix(in srgb, var(--cortex-bad) 12%, transparent);
    border-color: color-mix(in srgb, var(--cortex-bad) 55%, transparent);
  }
  .proc-btn:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .proc-btn:focus-visible,
  .proc-refresh:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 1px;
  }
  .proc-logs {
    margin: 0 8px 6px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-0, var(--cortex-canvas));
    overflow: hidden;
  }
  .proc-logs-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
  }
  .proc-logs-title {
    font-size: 11px;
    font-weight: 500;
    color: var(--cortex-text-2);
  }
  .proc-trunc {
    color: var(--cortex-text-3);
    margin-left: 4px;
  }
  .proc-refresh {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border: 0;
    background: transparent;
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: 11px;
    cursor: pointer;
    padding: 2px 4px;
    border-radius: 4px;
  }
  .proc-refresh:hover:not(:disabled) {
    color: var(--cortex-text);
    background: var(--cortex-surface-1);
  }
  .proc-log-pre {
    margin: 0;
    padding: 7px 8px;
    max-height: 132px;
    overflow: auto;
    font-family: var(--cortex-font-data);
    font-size: 11px;
    line-height: 1.45;
    color: var(--cortex-text);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .proc-log-empty {
    margin: 0;
    padding: 8px;
    font-size: 11px;
    color: var(--cortex-text-3);
  }
  @media (prefers-reduced-motion: reduce) {
    .proc-row,
    .proc-btn {
      transition: none;
    }
  }
</style>
