<script lang="ts">
  /**
   * Single slim header bar above the pure Bot Home Chat center pane on
   * `/autonomics?agentId=<id>`.
   *
   * Zero center tab bar and zero duplicate inner chat header: keeps only Bot
   * identity (name, role/status pills, model pill), Resume/Pause, Run now,
   * Export, and the single 3rd-pane toggle button.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import ChatExportMenu from "$lib/components/ChatExportMenu.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    autonomicStatusBadge,
    postureLabel,
    type AutonomicEntry,
  } from "$lib/autonomics.js";
  import type { ExportFormat } from "$lib/chat-export.js";
  import { sliceInspectorFacts } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  interface Props {
    entry: AutonomicEntry;
    busy?: boolean;
    pendingGateCount?: number;
    exportDisabled?: boolean;
    onExport?: (format: ExportFormat) => void | Promise<void>;
    onTogglePause: () => void;
    onRunNow: () => void;
  }

  let {
    entry,
    busy = false,
    pendingGateCount = 0,
    exportDisabled = true,
    onExport,
    onTogglePause,
    onRunNow,
  }: Props = $props();

  const inbox = $derived($botInboxStore);
  const statusBadge = $derived(autonomicStatusBadge(entry));
  const modelText = $derived(entry.model?.trim() || entry.provider?.trim() || "Default");
  const postureText = $derived(postureLabel(entry.policySummary, entry.toolPosture));
  const modelTooltip = $derived.by(() => {
    const parts = [entry.provider, entry.model, entry.tierProfile].filter(Boolean);
    return `${parts.length > 0 ? parts.join(" / ") : "Default model"} · Posture: ${postureText}`;
  });
  const isOrchestrator = $derived(entry.role === "orchestrator");
  const inspectorAttention = $derived(
    Math.max(pendingGateCount, sliceInspectorFacts(inbox.projection).attentionCount),
  );
</script>

<header class="ws-header" data-testid="bot-workspace-header">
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
    <Button
      size="sm"
      icon="panel-right"
      aria-pressed={inbox.inspectorOpen}
      aria-label={inspectorAttention > 0
        ? `Toggle bot panel (${inspectorAttention} needing attention)`
        : "Toggle bot panel"}
      class={inbox.inspectorOpen ? "ws-ins-on" : ""}
      data-testid="bot-workspace-inspector-toggle"
      onclick={() => botInboxStore.toggleInspector()}
    >
      Panel{#if inspectorAttention > 0}<span class="ws-ins-badge">{inspectorAttention}</span>{/if}
    </Button>
  </div>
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
  .ws-actions :global(.ws-ins-on) {
    background: var(--cortex-surface-3);
    border-color: var(--cortex-line-strong);
  }
  .ws-ins-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--cortex-warn-tint);
    color: var(--cortex-warn);
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    font-weight: 600;
    line-height: 1;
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
