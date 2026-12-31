<script lang="ts">
  import { onMount } from "svelte";
  import { get } from "svelte/store";
  import { chatStore } from "$lib/stores/chat-store.js";
  import ChatPanel from "$lib/components/ChatPanel.svelte";
  import CortexDeskShell from "$lib/components/CortexDeskShell.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import { freshChatPayload } from "$lib/chat-defaults.js";
  import { filterGeneralChatSessions, isBotManagedChatSession } from "$lib/chat-session-filter.js";
  import { settings } from "$lib/stores/settings.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { setApprovalView } from "$lib/stores/approval-watcher.js";

  const chat = $derived($chatStore);
  // The open chat shows its own approvals inline, so the app-wide toast skips them (approval-surface.ts).
  const openSessionId = $derived(chat.activeSessionId);
  $effect(() => (openSessionId ? setApprovalView({ kind: "chat", sessionId: openSessionId }) : undefined));
  // An open chat with nothing in it yet (the hero state): the only chat state with the ambient orbs.
  const emptyChat = $derived(
    chat.activeSessionId !== null &&
      !chat.loadingSession &&
      chat.activeTurns.length === 0 &&
      chat.activePendingApprovals.length + chat.activePendingInteractions.length === 0,
  );

  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let starting = $state(false);
  let startFailed = false;

  async function startFreshChat() {
    if (starting) return;
    starting = true;
    const reservedSeq = chatStore.beginNewSession();
    try {
      // The saved defaults, not the boot ones: a first load would otherwise open the chat on DEFAULTS.
      const payload = await freshChatPayload(await settings.ready());
      await chatStore.createSession(payload, { reservedSeq });
      startFailed = false;
    } catch (e) {
      startFailed = true;
      toast.error("Couldn't start a chat", e instanceof Error ? e.message : String(e));
    } finally {
      starting = false;
    }
  }

  async function loadChatSessions() {
    loadError = null;
    const startSeq = chatStore.navigationSeq();
    try {
      await chatStore.loadSessions();
    } catch (e) {
      loadError = e instanceof Error ? e.message : "Could not reach Cortex server.";
      return;
    }
    loaded = true;
    // User already clicked "+ New chat" or selected a session while initial hydration was settling.
    if (chatStore.navigationSeq() !== startSeq) return;
    const params = new URLSearchParams(window.location.search);
    const sessionParam = params.get("session");
    const generalSessions = filterGeneralChatSessions(get(chatStore).sessions);
    if (sessionParam) {
      void chatStore.selectSession(sessionParam);
    } else {
      const currentActive = get(chatStore).activeSessionId;
      const activeObj = currentActive
        ? get(chatStore).sessions.find((s) => s.sessionId === currentActive)
        : undefined;
      if (!currentActive || (activeObj && isBotManagedChatSession(activeObj))) {
        // Open the most recently used general chat (never auto-select a Bot Home/Worker session on /chat).
        const latest = [...generalSessions].sort((x, y) => y.lastUsedAt - x.lastUsedAt)[0];
        if (latest) void chatStore.selectSession(latest.sessionId);
      }
    }
  }

  onMount(() => {
    void loadChatSessions();
  });

  // No general chats yet (first visit, or the last one was deleted): open a fresh one so there is
  // always somewhere to type. A failed start is not retried in a loop.
  $effect(() => {
    if (!loaded || filterGeneralChatSessions(chat.sessions).length > 0 || starting || startFailed) return;
    void startFreshChat();
  });

</script>

<svelte:head>
  <title>Chat · Cortex</title>
</svelte:head>

<!-- Ambient orbs only behind an empty chat (spec 5.2: the one chat state with orbs). -->
<!-- An opaque canvas: the shell's engineering grid belongs behind page headers, never behind a transcript. -->
<CortexDeskShell ambient={emptyChat} class="bg-[var(--cortex-canvas)]">
  <div class="relative z-10 flex h-full min-h-0 overflow-hidden text-[var(--cortex-text)]">
    <div class="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      {#if loadError && !chat.activeSessionId}
        <div class="grid h-full w-full place-items-center" data-testid="chat-unreachable">
          <h1 class="sr-only">Chat</h1>
          <EmptyState icon="alert" title="Server unreachable" description={loadError}>
            {#snippet actions()}
              <Button variant="primary" icon="retry" onclick={() => void loadChatSessions()}>Retry</Button>
            {/snippet}
          </EmptyState>
        </div>
      {:else if !chat.activeSessionId}
        <div class="grid h-full w-full place-items-center">
          <h1 class="sr-only">Chat</h1>
          <EmptyState icon="chat" title="No chat open" description="Pick a chat on the left, or start a new one right away.">
            {#snippet actions()}
              <Button variant="primary" icon="plus" data-testid="empty-new-chat-btn" disabled={starting} onclick={() => void startFreshChat()}>
                {starting ? "Creating…" : "New chat"}
              </Button>
              <Button
                variant="default"
                icon="settings"
                data-testid="empty-configure-chat-btn"
                onclick={() => window.dispatchEvent(new CustomEvent("cortex:open-new-chat-config"))}
              >
                Configure
              </Button>
            {/snippet}
          </EmptyState>
        </div>
      {:else if chat.loadingSession}
        <div class="mx-auto flex h-full w-full max-w-[var(--cortex-chat-col)] flex-col gap-8 px-[var(--cortex-chat-gutter)] py-6" role="status" aria-label="Loading chat">
          {#each [["end", "w-2/5"], ["start", "w-3/5"], ["end", "w-1/3"], ["start", "w-1/2"]] as [side, width], i}
            <div class="flex {side === 'end' ? 'justify-end' : 'justify-start'}">
              <div class="chat-skeleton h-14 {width} rounded-xl" style:animation-delay="{i * 120}ms"></div>
            </div>
          {/each}
        </div>
      {:else}
        <ChatPanel
          sessionId={chat.activeSessionId}
          turns={chat.activeTurns}
          totals={chat.activeTotals}
          todo={chat.activeTodo}
          documentFailures={chat.activeDocumentFailures}
          sending={chat.sending}
          error={chat.error}
        />
      {/if}
    </div>
  </div>
</CortexDeskShell>
