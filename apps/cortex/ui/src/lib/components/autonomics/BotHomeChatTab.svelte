<script lang="ts">
  /**
   * Dedicated full-height 1:1 Home Chat tab for a selected Bot.
   *
   * - Lazily provisions / loads the Bot's canonical `homeSessionId` via
   *   `GET /api/autonomics/:id/home-chat` and publishes autonomous runs &
   *   delegation batches up to `BotWorkspace` for the right-side Inspector.
   * - Mounts the shared `ChatPanel` with `embedded={true}` so Chat owns 100%
   *   of the center pane height below the single unified `BotWorkspaceHeader`.
   */
  import { untrack } from "svelte";
  import ChatPanel from "$lib/components/ChatPanel.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    fetchBotHomeChat,
    type BotAutonomousRunCard,
  } from "$lib/bot-home-chat.js";
  import type { FleetDelegationBatch } from "$lib/fleet-team.js";
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import type { BotWorkerRecord } from "$lib/bot-workers.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { canonicalRunsStore } from "$lib/stores/canonical-runs.js";
  import { pendingReflexChatDraft } from "$lib/reflexes.js";
  import BotHomeDelegations from "$lib/components/autonomics/BotHomeDelegations.svelte";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import {
    inspectedAutonomousRun,
    inspectedDelegation,
    requestedBotRightTab,
  } from "$lib/stores/inspector-host.js";

  function inspectDelegation(batch: FleetDelegationBatch, legId: string | null): void {
    inspectedAutonomousRun.set(null);
    inspectedDelegation.set({ batch, selectedLegId: legId });
    requestedBotRightTab.set("inspector");
    botInboxStore.setInspectorOpen(true);
  }

  interface Props {
    entry: AutonomicEntry;
    activeWorker?: BotWorkerRecord | null;
    refreshToken?: number;
    onHomeChatLoaded?: (payload: {
      homeSessionId: string;
      autonomousRuns: readonly BotAutonomousRunCard[];
      delegationBatches: readonly FleetDelegationBatch[];
    }) => void;
  }

  let {
    entry,
    activeWorker = null,
    refreshToken = 0,
    onHomeChatLoaded,
  }: Props = $props();

  const chat = $derived($chatStore);
  const pendingDraft = $derived($pendingReflexChatDraft);
  const activeInitialDraft = $derived(
    !activeWorker && pendingDraft && pendingDraft.autonomicId === entry.id ? pendingDraft.prompt : "",
  );

  let loading = $state(true);
  let loadError = $state("");
  let homeSessionId = $state<string | null>(null);
  let loadedBotId = $state<string | null>(null);
  let delegationBatches = $state<readonly FleetDelegationBatch[]>([]);
  let loadSeq = 0;
  let selectTargetSeq = 0;

  const targetSessionId = $derived(activeWorker?.sessionId ?? homeSessionId);

  async function loadHomeChat(botId: string, isBackgroundRefresh: boolean): Promise<void> {
    const seq = ++loadSeq;
    if (!isBackgroundRefresh) {
      loading = true;
      loadError = "";
    }
    const res = await fetchBotHomeChat(botId);
    if (seq !== loadSeq) return;
    if (!res.ok) {
      if (!isBackgroundRefresh) {
        loading = false;
        loadError = res.error;
      }
      return;
    }
    loadedBotId = botId;
    homeSessionId = res.data.homeSessionId;
    delegationBatches = res.data.delegationBatches ?? [];
    canonicalRunsStore.hydrateFromAutonomousRuns(res.data.autonomousRuns);
    onHomeChatLoaded?.({
      homeSessionId: res.data.homeSessionId,
      autonomousRuns: res.data.autonomousRuns,
      delegationBatches: res.data.delegationBatches ?? [],
    });
    loading = false;
  }

  async function selectTargetSession(sessionId: string): Promise<void> {
    const seq = ++selectTargetSeq;
    void chatStore.loadSessions().catch(() => {
      // ignore transient network errors; selectSession fetches the target directly
    });
    if (seq !== selectTargetSeq) return;
    await chatStore.selectSession(sessionId);
  }

  $effect(() => {
    const botId = entry.id;
    const configured = entry.configured;
    const _token = refreshToken;
    void _token;
    untrack(() => {
      if (!configured) {
        loading = false;
        loadedBotId = null;
        homeSessionId = null;
        return;
      }
      const switchedBot = loadedBotId !== botId;
      if (switchedBot) {
        // Clear stale homeSessionId from previous bot immediately so targetSessionId never points at it.
        homeSessionId = null;
        loadedBotId = null;
        delegationBatches = [];
      }
      void loadHomeChat(botId, !switchedBot && homeSessionId !== null);
    });
  });

  // Single authoritative session-selection effect: switches cleanly across Bot Home Chats & Subagent Workers.
  $effect(() => {
    const sid = targetSessionId;
    untrack(() => {
      if (!sid) return;
      void selectTargetSession(sid);
    });
  });

  // Keep the center ChatQuickBar in sync when Bot Settings on the right pane
  // mutates toolPosture, provider, model, strategy, or maxIterations.
  let lastSyncedSig = "";
  $effect(() => {
    const sig = [
      entry.id,
      entry.toolPosture ?? "",
      entry.provider ?? "",
      entry.model ?? "",
      entry.strategy ?? "",
      entry.maxIterations ?? "",
    ].join("|");
    const homeId = homeSessionId;
    untrack(() => {
      if (!homeId) {
        lastSyncedSig = sig;
        return;
      }
      if (lastSyncedSig && lastSyncedSig !== sig) {
        void chatStore.loadSessions().catch(() => {});
      }
      lastSyncedSig = sig;
    });
  });

  // Refresh autonomous runs & delegation batches whenever an active Home Chat
  // turn finishes (completed, failed, or stopped) so the floating `N running ^`
  // pill and right-panel `In progress` section clear immediately.
  let wasSendingActive = false;
  $effect(() => {
    const isSendingActive = Boolean(
      targetSessionId && chat.activeSessionId === targetSessionId && chat.sending,
    );
    const botId = entry.id;
    const configured = entry.configured;
    untrack(() => {
      if (wasSendingActive && !isSendingActive && configured && homeSessionId) {
        void loadHomeChat(botId, true);
      }
      wasSendingActive = isSendingActive;
    });
  });

  // Live WS sync for background turns & reflex deliveries into this Home Chat / Worker session.
  $effect(() => {
    if (typeof window === "undefined") return;
    const onResourceChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ resource?: string; action?: string; id?: string }>).detail;
      if (!detail) return;
      if ((detail.resource === "runs" || detail.resource === "bot-workers") && entry.configured && homeSessionId) {
        void loadHomeChat(entry.id, true);
        return;
      }
      if (detail.resource !== "chat") return;
      const sid = targetSessionId;
      if (!sid) return;
      if (detail.id && detail.id !== sid) return;
      if (
        detail.action === "turn-started" ||
        detail.action === "peer-wake" ||
        detail.action === "worker-wake"
      ) {
        void chatStore.resumeActiveTurn(sid);
        return;
      }
      if (detail.action === "turn" || detail.action === "turn-ended") {
        void chatStore.refreshActive();
        if (entry.configured && homeSessionId) {
          void loadHomeChat(entry.id, true);
        }
      }
    };
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    return () => {
      window.removeEventListener("cortex:resource-changed", onResourceChanged);
    };
  });
</script>

<div
  class="home-chat-tab"
  data-testid="bot-home-chat-tab"
  data-home-session-id={homeSessionId ?? ""}
  data-active-session-id={targetSessionId ?? ""}
  data-worker-id={activeWorker?.id ?? ""}
>
  <div class="chat-host">
    {#if !entry.configured}
      <div class="home-state">
        <p class="state-copy">
          This agent is an external RunLedger entry without a saved Cortex Bot manifest.
          Create a configured Bot to enable its dedicated Home Chat.
        </p>
      </div>
    {:else if !activeWorker && loadError}
      <div class="home-state" role="alert">
        <Icon name="alert" size="sm" />
        <p class="state-copy">{loadError}</p>
        <Button size="sm" variant="default" icon="retry" onclick={() => void loadHomeChat(entry.id, false)}>
          Retry
        </Button>
      </div>
    {:else if (!activeWorker && loading) || !targetSessionId}
      <div class="home-state">
        <p class="state-copy">
          Opening {activeWorker ? activeWorker.slug : `${entry.name || entry.id} Home Chat`}…
        </p>
      </div>
    {:else}
      {#if !activeWorker}
        <BotHomeDelegations batches={delegationBatches} onInspectLeg={inspectDelegation} />
      {/if}
      {#key targetSessionId}
        <ChatPanel
          embedded={true}
          sessionId={targetSessionId}
          initialDraft={activeInitialDraft}
          workerContext={activeWorker
            ? {
                botId: entry.id,
                workerId: activeWorker.id,
                slug: activeWorker.slug,
                name: activeWorker.name,
                status: activeWorker.status,
              }
            : null}
          turns={chat.activeSessionId === targetSessionId ? chat.activeTurns : []}
          totals={chat.activeSessionId === targetSessionId ? chat.activeTotals : undefined}
          todo={chat.activeSessionId === targetSessionId ? chat.activeTodo : []}
          documentFailures={chat.activeSessionId === targetSessionId ? chat.activeDocumentFailures : []}
          sending={chat.activeSessionId === targetSessionId ? chat.sending : false}
          error={chat.activeSessionId === targetSessionId ? chat.error : null}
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
</style>
