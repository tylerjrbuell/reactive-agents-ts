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
  import { chatStore } from "$lib/stores/chat-store.js";

  interface Props {
    entry: AutonomicEntry;
    refreshToken?: number;
    onHomeChatLoaded?: (payload: {
      homeSessionId: string;
      autonomousRuns: readonly BotAutonomousRunCard[];
      delegationBatches: readonly FleetDelegationBatch[];
    }) => void;
  }

  let {
    entry,
    refreshToken = 0,
    onHomeChatLoaded,
  }: Props = $props();

  const chat = $derived($chatStore);

  let loading = $state(true);
  let loadError = $state("");
  let homeSessionId = $state<string | null>(null);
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
    onHomeChatLoaded?.({
      homeSessionId: res.data.homeSessionId,
      autonomousRuns: res.data.autonomousRuns,
      delegationBatches: res.data.delegationBatches ?? [],
    });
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
        return;
      }
      void loadHomeChat(botId);
    });
  });
</script>

<div class="home-chat-tab" data-testid="bot-home-chat-tab" data-home-session-id={homeSessionId ?? ""}>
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
          embedded={true}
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
