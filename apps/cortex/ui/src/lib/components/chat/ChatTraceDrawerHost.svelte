<script lang="ts">
  /**
   * Responsive host wrapper for the unified right-side `ChatTraceDrawer`
   * (Context | Steps | Trace | Receipt | Ledger). Syncs with the single
   * `botInboxStore.inspectorOpen` toggle so the TopBar panel icon and
   * ChatHeader `Inspector` button never open two colliding right drawers.
   */
  import { onMount, untrack } from "svelte";
  import ChatTraceDrawer from "$lib/components/ChatTraceDrawer.svelte";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";
  import { unifiedChatInspectorCount } from "$lib/stores/inspector-host.js";
  import type { ChatTotals } from "$lib/stores/chat-cost.js";
  import type { ChatSession, ChatTurn } from "$lib/stores/chat-store.js";

  interface Props {
    open: boolean;
    overlay: boolean;
    width: number;
    turn: ChatTurn | undefined;
    session: ChatSession | undefined;
    totals: ChatTotals | undefined;
    turns: ChatTurn[];
    sessionId: string;
    initialTab: "context" | "steps" | "trace" | "surface" | "receipt" | "ledger";
    onSelectTurn: (id: number) => void;
    onWidth: (w: number) => void;
    onClose: () => void;
  }

  let {
    open,
    overlay,
    width,
    turn,
    session,
    totals,
    turns,
    sessionId,
    initialTab,
    onSelectTurn,
    onWidth,
    onClose,
  }: Props = $props();

  const unifiedOpen = $derived($botInboxStore.inspectorOpen);
  let lastPropOpen = untrack(() => open);

  // Sync one-way when ChatPanel explicitly opens the inspector (e.g. ContextMeter "Inspect context").
  $effect(() => {
    if (open && !lastPropOpen) {
      botInboxStore.setInspectorOpen(true);
    }
    lastPropOpen = open;
  });

  onMount(() => {
    unifiedChatInspectorCount.update((n) => n + 1);
    return () => {
      unifiedChatInspectorCount.update((n) => Math.max(0, n - 1));
    };
  });

  function handleClose() {
    botInboxStore.setInspectorOpen(false);
    onClose();
  }
</script>

{#if unifiedOpen}
  {#if overlay}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="absolute inset-0 z-10 bg-black/40 backdrop-blur-[1px]"
      onclick={handleClose}
      aria-hidden="true"
    ></div>
  {/if}
  <ChatTraceDrawer
    {turn}
    {session}
    {totals}
    {turns}
    {sessionId}
    {overlay}
    {width}
    {initialTab}
    {onSelectTurn}
    {onWidth}
    onClose={handleClose}
  />
{/if}
