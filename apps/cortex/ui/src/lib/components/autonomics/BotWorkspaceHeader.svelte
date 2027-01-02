<script lang="ts">
  /**
   * Single slim 48px header bar above the pure Bot Home Chat (or direct
   * subagent worker drill-in Chat) on `/autonomics?agentId=<id>`.
   *
   * - Bot mode: Bot identity (name, role/status pills, model pill),
   *   Resume/Pause, Run now, and Export.
   * - Worker drill-in mode: crisp breadcrumb (`← parent-bot / worker-slug`),
   *   worker status pill, model pill, `Stop` / `Resume` control, and Export.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import ChatContextMeter from "$lib/components/ChatContextMeter.svelte";
  import ChatExportMenu from "$lib/components/ChatExportMenu.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { isLocalProviderId } from "$lib/local-cost.js";
  import type { ComponentProps } from "svelte";
  import {
    autonomicStatusBadge,
    postureLabel,
    type AutonomicEntry,
  } from "$lib/autonomics.js";
  import { reconcileBotOverviewEntry } from "$lib/bot-overview-rows.js";
  import { canonicalRunsStore } from "$lib/stores/canonical-runs.js";
  import {
    workerCanResume,
    workerStatusLabel,
    workerStatusTone,
    type BotWorkerRecord,
  } from "$lib/bot-workers.js";
  import type { ExportFormat } from "$lib/chat-export.js";

  interface Props {
    entry: AutonomicEntry;
    activeWorker?: BotWorkerRecord | null;
    busy?: boolean;
    workerBusy?: boolean;
    exportDisabled?: boolean;
    /** Live context-window meter inputs (`contextMeterOf`) for the active Bot/Worker chat. */
    meter?: Omit<ComponentProps<typeof ChatContextMeter>, "onOpenPanel" | "onCompact" | "compacting"> | undefined;
    /** Open the unified right-hand Inspector tab on click. */
    onOpenContext?: () => void;
    /** One-click manual `/compact` offered in the meter when context is filling. */
    onCompact?: () => void;
    /** Manual `/compact` is currently running. */
    compacting?: boolean;
    onExport?: (format: ExportFormat) => void | Promise<void>;
    onTogglePause: () => void;
    onRunNow: () => void;
    onToggleWorkerStop?: () => void;
  }

  let {
    entry,
    activeWorker = null,
    busy = false,
    workerBusy = false,
    exportDisabled = true,
    meter,
    onOpenContext,
    onCompact,
    compacting = false,
    onExport,
    onTogglePause,
    onRunNow,
    onToggleWorkerStop,
  }: Props = $props();

  const canonicalRuns = $derived($canonicalRunsStore);
  const reconciledEntry = $derived(reconcileBotOverviewEntry(entry, [], [], canonicalRuns));
  const activeProvider = $derived(activeWorker?.provider ?? reconciledEntry.provider ?? "");

  const statusBadge = $derived(autonomicStatusBadge(reconciledEntry));
  const modelText = $derived(entry.model?.trim() || entry.provider?.trim() || "Default");
  const postureText = $derived(postureLabel(entry.policySummary, entry.toolPosture));
  const modelTooltip = $derived.by(() => {
    const parts = [entry.provider, entry.model, entry.tierProfile].filter(Boolean);
    return `${parts.length > 0 ? parts.join(" / ") : "Default model"} · Posture: ${postureText}`;
  });
  const isOrchestrator = $derived(entry.role === "orchestrator");

  const workerModelText = $derived(
    activeWorker ? activeWorker.model?.trim() || activeWorker.provider?.trim() || "Default" : "",
  );
  const workerModelTooltip = $derived.by(() => {
    if (!activeWorker) return "";
    const parts = [activeWorker.provider, activeWorker.model].filter(Boolean);
    return `${parts.join(" / ")} · Posture: ${activeWorker.toolPosture}`;
  });
  const canResumeWorker = $derived(activeWorker ? workerCanResume(activeWorker.status) : false);
</script>

<header class="ws-header" data-testid="bot-workspace-header">
  {#if activeWorker}
    <div class="ws-left" data-testid="worker-breadcrumb">
      <IconButton
        icon="back"
        label="Back to {entry.name || entry.id}"
        size="sm"
        href="/autonomics?agentId={encodeURIComponent(entry.id)}"
        data-testid="worker-breadcrumb-back"
      />
      <a
        class="ws-crumb-parent"
        href="/autonomics?agentId={encodeURIComponent(entry.id)}"
        data-testid="worker-breadcrumb-parent"
        use:tooltip={`Return to ${entry.name || entry.id} Home Chat`}
      >
        {entry.name || entry.id}
      </a>
      <span class="ws-crumb-sep" aria-hidden="true">/</span>
      <h1
        class="ws-name"
        data-testid="worker-breadcrumb-slug"
        use:tooltip={`${activeWorker.name} (${activeWorker.slug})`}
      >
        {activeWorker.slug}
      </h1>
      <span data-testid="worker-status-pill">
        <Badge tone={workerStatusTone(activeWorker.status)}>
          {workerStatusLabel(activeWorker.status)}
        </Badge>
      </span>
      <span class="ws-model-pill" use:tooltip={workerModelTooltip}>{workerModelText}</span>
    </div>

    <div class="ws-actions">
      {#if meter}
        <span class="ws-ctx" data-testid="bot-workspace-context-meter">
          <ChatContextMeter
            {...meter}
            local={isLocalProviderId(activeProvider)}
            onOpenPanel={onOpenContext}
            {onCompact}
            {compacting}
          />
        </span>
      {/if}
      {#if onToggleWorkerStop}
        <Button
          size="sm"
          variant={canResumeWorker ? "default" : "ghost"}
          icon={canResumeWorker ? "play" : "stop"}
          disabled={workerBusy}
          onclick={onToggleWorkerStop}
          data-testid="worker-stop-resume-btn"
        >
          {canResumeWorker ? "Resume" : "Stop"}
        </Button>
      {/if}
      {#if onExport}
        <ChatExportMenu disabled={exportDisabled} {onExport} />
      {/if}
    </div>
  {:else}
    <div class="ws-left">
      <IconButton
        icon="back"
        label="All autonomics"
        size="sm"
        href="/autonomics"
        data-testid="bot-workspace-back"
      />
      <h1 class="ws-name" use:tooltip={entry.id}>{entry.name || entry.id}</h1>
      {#if isOrchestrator}
        <span data-testid="bot-role-badge">
          <Badge tone="accent">Orchestrator</Badge>
        </span>
      {/if}
      <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
      <span class="ws-model-pill" use:tooltip={modelTooltip}>{modelText}</span>
    </div>

    <div class="ws-actions">
      {#if meter}
        <span class="ws-ctx" data-testid="bot-workspace-context-meter">
          <ChatContextMeter
            {...meter}
            local={isLocalProviderId(activeProvider)}
            onOpenPanel={onOpenContext}
            {onCompact}
            {compacting}
          />
        </span>
      {/if}
      {#if entry.configured}
        <Button
          size="sm"
          variant="ghost"
          icon={entry.status === "paused" ? "play" : "pause"}
          disabled={busy}
          onclick={onTogglePause}
          data-testid="bot-toggle-pause-btn"
        >
          {entry.status === "paused" ? "Resume" : "Pause"}
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="play"
          disabled={busy}
          onclick={onRunNow}
          data-testid="bot-run-now-btn"
        >
          Run now
        </Button>
      {/if}
      {#if onExport}
        <ChatExportMenu disabled={exportDisabled} {onExport} />
      {/if}
    </div>
  {/if}
</header>

<style>
  .ws-header {
    position: sticky;
    top: 0;
    z-index: 15;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 48px;
    padding: 7px 16px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
    flex-shrink: 0;
    min-width: 0;
  }
  .ws-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .ws-crumb-parent {
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    color: var(--cortex-text-2);
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 160px;
    flex-shrink: 1;
  }
  .ws-crumb-parent:hover {
    color: var(--cortex-text);
    text-decoration: underline;
  }
  .ws-crumb-sep {
    color: var(--cortex-text-3);
    font-size: var(--cortex-t-sm);
    flex-shrink: 0;
  }
  .ws-name {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 240px;
  }
  .ws-model-pill {
    display: inline-flex;
    align-items: center;
    height: 22px;
    padding: 0 8px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-1);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    max-width: 200px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 1;
  }
  .ws-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .ws-ctx {
    display: inline-flex;
    align-items: center;
    margin-right: 2px;
  }
  @media (max-width: 820px) {
    .ws-model-pill {
      display: none;
    }
    .ws-header {
      padding: 6px 12px;
    }
  }
</style>
