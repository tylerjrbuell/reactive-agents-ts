<script lang="ts">
  /**
   * Dedicated Orca-style 3-pane Bot Workspace on `/autonomics?agentId=<id>`.
   *
   * - Center pane = ONE slim `BotWorkspaceHeader` + 100% pure, full-height
   *   `BotHomeChatTab` (zero tab bar in center, zero stacked run shelves).
   * - 3rd right pane = single unified resizable drawer hosting ALL Bot tabs
   *   (`Home` | `Settings` | `Triggers` | `Team` | `Inspector`) via
   *   `botWorkspaceInspectorContext`.
   */
  import { goto } from "$app/navigation";
  import { page } from "$app/stores";
  import { onDestroy, setContext, untrack } from "svelte";
  import BotWorkspaceHeader from "$lib/components/autonomics/BotWorkspaceHeader.svelte";
  import BotHomeChatTab from "$lib/components/autonomics/BotHomeChatTab.svelte";
  import type { BotAutonomousRunCard } from "$lib/bot-home-chat.js";
  import type {
    BotInboxDecisionGate,
    BotInboxWait,
    BotInboxWorkItem,
  } from "$lib/bot-inbox.js";
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import type { ExportFormat } from "$lib/chat-export.js";
  import { exportChatConversation } from "$lib/chat-history-actions.js";
  import { contextMeterOf } from "$lib/chat-token-usage.js";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";
  import type { TriggerFiringRecord, TriggerRecord } from "$lib/triggers.js";
  import {
    resumeBotWorkerApi,
    stopBotWorkerApi,
    workerCanResume,
    type BotWorkerRecord,
  } from "$lib/bot-workers.js";
  import { autonomicsStore } from "$lib/stores/autonomics-store.js";
  import { canonicalRunsStore, isTerminalRunStatus } from "$lib/stores/canonical-runs.js";
  import {
    reconcileBotAutonomousRuns,
    reconcileBotOverviewEntry,
  } from "$lib/bot-overview-rows.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { toast } from "$lib/stores/toast-store.js";
  import {
    botWorkspaceInspectorContext,
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
    type BotRightPaneTab,
  } from "$lib/stores/inspector-host.js";

  interface Props {
    entry: AutonomicEntry;
    allEntries: readonly AutonomicEntry[];
    triggers: readonly TriggerRecord[];
    firings: readonly TriggerFiringRecord[];
    pendingGates: readonly BotInboxDecisionGate[];
    pendingWaits: readonly BotInboxWait[];
    workItems: readonly BotInboxWorkItem[];
    workItemVersions: Readonly<Record<string, number>>;
    busy?: boolean;
    triggersBusyById?: Readonly<Record<string, boolean>>;
    autonomicNames?: Readonly<Record<string, string>>;
    actionNotice?: { tone: "ok" | "bad"; text: string } | null;
    refreshToken?: number;
    onTogglePause: () => void;
    onRunNow: () => void;
    onDelete: () => void;
    onNotice: (notice: { tone: "ok" | "bad"; text: string }) => void;
  }

  let {
    entry,
    allEntries,
    triggers,
    firings,
    pendingGates,
    pendingWaits,
    workItems,
    workItemVersions,
    busy = false,
    triggersBusyById = {},
    autonomicNames = {},
    actionNotice = null,
    refreshToken = 0,
    onTogglePause,
    onRunNow,
    onDelete,
    onNotice,
  }: Props = $props();

  const chat = $derived($chatStore);
  const canonicalRuns = $derived($canonicalRunsStore);
  let lastBotId = untrack(() => entry.id);
  let homeSessionId = $state<string | null>(null);
  let autonomousRuns = $state<readonly BotAutonomousRunCard[]>([]);
  let delegationBatches = $state<readonly FleetDelegationBatch[]>([]);
  let lastNoticeRef = untrack(() => actionNotice);
  let workerBusy = $state(false);
  let liveRefreshCounter = $state(0);
  const seenSettledRunIds = new Set<string>();

  const reconciledAutonomousRuns = $derived(
    reconcileBotAutonomousRuns(autonomousRuns, canonicalRuns, entry.id),
  );
  const reconciledEntry = $derived(
    reconcileBotOverviewEntry(entry, autonomousRuns, reconciledAutonomousRuns, canonicalRuns),
  );

  // Trigger one server summary refresh when a live WS run for this bot settles (zero setInterval).
  $effect(() => {
    const id = entry.id;
    let newlySettled = false;
    for (const rec of Object.values(canonicalRuns)) {
      if (
        rec.agentId === id &&
        rec.settledLive === true &&
        isTerminalRunStatus(rec.status) &&
        !seenSettledRunIds.has(rec.runId)
      ) {
        seenSettledRunIds.add(rec.runId);
        newlySettled = true;
      }
    }
    if (newlySettled) {
      untrack(() => {
        liveRefreshCounter += 1;
      });
    }
  });

  const selectedWorkerId = $derived($page.url.searchParams.get("workerId")?.trim() || null);
  const activeWorker = $derived<BotWorkerRecord | null>(
    selectedWorkerId
      ? (entry.workers?.find((w) => w.id === selectedWorkerId || w.slug === selectedWorkerId) ?? null)
      : null,
  );
  const activeSessionId = $derived(activeWorker?.sessionId ?? homeSessionId);

  // Smoothly fall back to Bot Home Chat when the currently viewed worker is archived or cleared.
  $effect(() => {
    if (selectedWorkerId && entry.workers !== undefined && activeWorker === null) {
      void goto(`/autonomics?agentId=${encodeURIComponent(entry.id)}`, { replaceState: true });
    }
  });

  setContext("botSubAgentNavigator", {
    getBotId: () => entry.id,
    getWorkers: () => entry.workers ?? [],
    openWorker: (workerId: string) => {
      void goto(
        `/autonomics?agentId=${encodeURIComponent(entry.id)}&workerId=${encodeURIComponent(workerId)}`,
      );
    },
  });

  function mapUrlTabToRightPane(raw: string | null | undefined): BotRightPaneTab | null {
    const v = (raw ?? "").trim().toLowerCase();
    if (v === "team") return "team";
    if (v === "triggers" || v === "reflexes") return "triggers";
    if (v === "config" || v === "settings") return "settings";
    if (v === "inspector") return "inspector";
    if (v === "home" || v === "overview") return "home";
    return null;
  }

  // Route transient action notices to non-height-stealing toasts instead of a boxed banner wall above Chat.
  $effect(() => {
    const notice = actionNotice;
    if (notice && notice !== lastNoticeRef) {
      if (notice.tone === "bad") toast.error(notice.text);
      else toast.success(notice.text);
    }
    lastNoticeRef = notice;
  });

  // Reset per-bot transient state when switching Bots, and honor deep-link ?tab= in the 3rd right pane.
  $effect(() => {
    const id = entry.id;
    const urlRightTab = mapUrlTabToRightPane($page.url.searchParams.get("tab"));
    untrack(() => {
      if (id !== lastBotId) {
        lastBotId = id;
        seenSettledRunIds.clear();
        homeSessionId = null;
        autonomousRuns = [];
        delegationBatches = [];
        inspectedAutonomousRun.set(null);
        inspectedDelegation.set(null);
        requestedBotRightTab.set(urlRightTab ?? "home");
        if (urlRightTab) botInboxStore.setInspectorOpen(true);
      } else if (urlRightTab) {
        requestedBotRightTab.set(urlRightTab);
        botInboxStore.setInspectorOpen(true);
      }
    });
  });

  // Keep the single unified 3rd right pane context synced with live Bot state.
  $effect(() => {
    botWorkspaceInspectorContext.set({
      botId: reconciledEntry.id,
      botName: reconciledEntry.name || reconciledEntry.id,
      entry: reconciledEntry,
      allEntries,
      autonomousRuns: reconciledAutonomousRuns,
      delegationBatches,
      pendingGates,
      pendingWaits,
      workItems,
      triggers,
      firings,
      triggersBusyById,
      autonomicNames,
      workItemVersions,
      busy,
      onNotice,
      onDelete,
      onTogglePause,
      onRunNow,
      onOpenWorker: (workerId: string) => {
        void goto(
          `/autonomics?agentId=${encodeURIComponent(entry.id)}&workerId=${encodeURIComponent(workerId)}`,
        );
      },
    });
  });

  onDestroy(() => {
    botWorkspaceInspectorContext.set(null);
    requestedBotRightTab.set(null);
    inspectedAutonomousRun.set(null);
    inspectedDelegation.set(null);
  });

  const activeTurns = $derived(
    activeSessionId && chat.activeSessionId === activeSessionId ? chat.activeTurns : [],
  );
  const activeTotals = $derived(
    activeSessionId && chat.activeSessionId === activeSessionId ? chat.activeTotals : undefined,
  );
  const contextMeter = $derived(contextMeterOf(activeTurns, activeTotals));
  const exportDisabled = $derived(!activeSessionId || activeTurns.length === 0);

  function handleOpenContext(): void {
    requestedBotRightTab.set("inspector");
    botInboxStore.setInspectorOpen(true);
  }

  async function handleCompact(): Promise<void> {
    if (chat.sending || chat.compacting) return;
    try {
      const removed = await chatStore.compact();
      toast.success(removed > 0 ? "Context compacted" : "Nothing to compact yet");
    } catch (e) {
      toast.error("Compact failed", e instanceof Error ? e.message : String(e));
    }
  }

  async function handleExport(format: ExportFormat): Promise<void> {
    if (!activeSessionId) return;
    await exportChatConversation(CORTEX_SERVER_URL, activeSessionId, format, toast);
  }

  async function handleToggleWorkerStop(): Promise<void> {
    if (!activeWorker) return;
    workerBusy = true;
    const resuming = workerCanResume(activeWorker.status);
    const res = resuming
      ? await resumeBotWorkerApi(entry.id, activeWorker.id)
      : await stopBotWorkerApi(entry.id, activeWorker.id);
    workerBusy = false;
    if (!res.ok) {
      onNotice({ tone: "bad", text: res.error });
      return;
    }
    onNotice({
      tone: "ok",
      text: resuming ? `Resumed ${activeWorker.slug}.` : `Stopped ${activeWorker.slug}.`,
    });
    await autonomicsStore.refresh();
  }
</script>

<div class="bot-workspace" data-testid="bot-workspace" data-bot-id={entry.id}>
  <BotWorkspaceHeader
    entry={reconciledEntry}
    {activeWorker}
    activeWorkerWaits={entry.activeWorkerWaits ?? []}
    {busy}
    {workerBusy}
    {exportDisabled}
    meter={activeSessionId ? contextMeter : undefined}
    onOpenContext={handleOpenContext}
    onOpenWaitingWorker={(workerId) => {
      void goto(
        `/autonomics?agentId=${encodeURIComponent(entry.id)}&workerId=${encodeURIComponent(workerId)}`,
      );
    }}
    onCompact={activeTurns.length > 0 && !chat.sending ? () => void handleCompact() : undefined}
    compacting={chat.compacting}
    onExport={handleExport}
    {onTogglePause}
    {onRunNow}
    onToggleWorkerStop={handleToggleWorkerStop}
  />

  <div class="ws-chat-panel">
    <BotHomeChatTab
      {entry}
      {activeWorker}
      refreshToken={refreshToken + liveRefreshCounter}
      onHomeChatLoaded={(payload) => {
        homeSessionId = payload.homeSessionId;
        autonomousRuns = payload.autonomousRuns;
        delegationBatches = payload.delegationBatches;
        canonicalRunsStore.hydrateFromAutonomousRuns(payload.autonomousRuns);
      }}
    />
  </div>
</div>

<style>
  .bot-workspace {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
    background: var(--cortex-canvas);
    color: var(--cortex-text);
  }
  .ws-chat-panel {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
</style>
