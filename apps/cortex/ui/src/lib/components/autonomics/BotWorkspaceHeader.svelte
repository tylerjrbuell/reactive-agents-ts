<script lang="ts">
  /**
   * Sticky compact Bot Workspace header on `/autonomics?agentId=<id>`
   * (Issue #470, Slice A): Bot name, role pill, active model/tier pill,
   * posture pill, Active/Pause toggle, Run now button, and 3 clean tabs:
   * `Home Chat` (default) | `Team` | `Config & Triggers`.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Tabs from "$lib/components/kit/Tabs.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    autonomicStatusBadge,
    postureLabel,
    type AutonomicEntry,
  } from "$lib/autonomics.js";
  import type { BotWorkspaceTab } from "$lib/bot-home-chat.js";

  interface Props {
    entry: AutonomicEntry;
    activeTab: BotWorkspaceTab;
    busy?: boolean;
    pendingGateCount?: number;
    triggerCount?: number;
    onTabChange: (tab: BotWorkspaceTab) => void;
    onTogglePause: () => void;
    onRunNow: () => void;
  }

  let {
    entry,
    activeTab,
    busy = false,
    pendingGateCount = 0,
    triggerCount = 0,
    onTabChange,
    onTogglePause,
    onRunNow,
  }: Props = $props();

  const statusBadge = $derived(autonomicStatusBadge(entry));
  const modelPill = $derived.by(() => {
    const modelPart = entry.model?.trim() || entry.provider?.trim() || "Default model";
    return entry.tierProfile ? `${modelPart} · ${entry.tierProfile}` : modelPart;
  });
  const postureText = $derived(postureLabel(entry.policySummary, entry.toolPosture));
  const isOrchestrator = $derived(entry.role === "orchestrator");
  const peerCount = $derived(entry.teamConfig?.peers.length ?? 0);

  const tabs = $derived([
    { id: "home-chat", label: "Home Chat", ...(pendingGateCount > 0 ? { count: pendingGateCount } : {}) },
    { id: "team", label: "Team & Routing", ...(isOrchestrator && peerCount > 0 ? { count: peerCount } : {}) },
    { id: "config", label: "Config & Triggers", ...(triggerCount > 0 ? { count: triggerCount } : {}) },
  ]);

  let boundTab = $state<string>("home-chat");
  $effect(() => {
    boundTab = activeTab;
  });
  $effect(() => {
    if (boundTab !== activeTab && (boundTab === "home-chat" || boundTab === "team" || boundTab === "config")) {
      onTabChange(boundTab);
    }
  });
</script>

<header class="ws-header" data-testid="bot-workspace-header">
  <div class="ws-top">
    <div class="ws-identity">
      <IconButton
        icon="back"
        label="All autonomics"
        size="sm"
        href="/autonomics"
        data-testid="bot-workspace-back"
      />
      <div class="ws-title-group">
        <div class="ws-title-row">
          <h1 class="ws-name" use:tooltip={entry.id}>{entry.name || entry.id}</h1>
          <span data-testid="bot-role-badge">
            <Badge tone={isOrchestrator ? "accent" : "neutral"}>
              {isOrchestrator ? "Orchestrator" : "Specialist"}
            </Badge>
          </span>
          <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
        </div>
        <div class="ws-pills">
          <span class="ws-pill ws-mono" use:tooltip={"Active model and tier profile"}>{modelPill}</span>
          <span class="ws-pill" use:tooltip={"Tool posture"}>{postureText}</span>
        </div>
      </div>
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
    </div>
  </div>

  <div class="ws-tabs" data-testid="bot-workspace-tabs">
    <Tabs
      items={tabs}
      bind:value={boundTab}
      label="Bot workspace sections"
      idBase="bot-workspace"
    />
  </div>
</header>

<style>
  .ws-header {
    position: sticky;
    top: 0;
    z-index: 15;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 24px 0;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
    flex-shrink: 0;
  }
  .ws-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .ws-identity {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 280px;
  }
  .ws-title-group {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .ws-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .ws-name {
    margin: 0;
    font-size: var(--cortex-t-md);
    font-weight: 600;
    color: var(--cortex-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 320px;
  }
  .ws-pills {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .ws-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border: 1px solid var(--cortex-line);
    border-radius: 999px;
    background: var(--cortex-surface-1);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ws-mono {
    font-family: var(--cortex-font-data);
  }
  .ws-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    flex-wrap: wrap;
  }
  .ws-tabs {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  @media (max-width: 680px) {
    .ws-header {
      padding: 10px 14px 0;
    }
  }
</style>
