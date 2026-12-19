<script lang="ts">
  /**
   * Responsive host wrapper for `ChatTraceDrawer`: renders the scrim backdrop
   * when the drawer is in overlay mode and wires drawer callbacks back to
   * `ChatPanel.svelte`.
   */
  import ChatTraceDrawer from "$lib/components/ChatTraceDrawer.svelte";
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
    initialTab: "context" | "steps" | "trace";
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
</script>

{#if open}
  {#if overlay}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="absolute inset-0 z-10 bg-black/40 backdrop-blur-[1px]"
      onclick={onClose}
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
    {onClose}
  />
{/if}
