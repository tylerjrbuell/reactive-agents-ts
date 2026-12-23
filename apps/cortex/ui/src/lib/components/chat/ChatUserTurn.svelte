<script lang="ts">
  import { getContext } from "svelte";
  import type { ChatTurn } from "$lib/stores/chat-store.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import ChatTurnActions from "$lib/components/ChatTurnActions.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import ChatSentAttachments from "$lib/components/chat/ChatSentAttachments.svelte";
  import { endingBadge } from "$lib/turn-ending.js";
  import { userTurnView } from "$lib/chat-edit-restore.js";
  import { parseWorkerWakeTurn } from "$lib/bot-worker-wakeup.js";
  import { parsePeerMessageTurn } from "$lib/peer-message-turn.js";
  import PeerMessageCard from "$lib/components/chat/PeerMessageCard.svelte";
  import { fade } from "svelte/transition";

  interface BotSubAgentNavigator {
    readonly openWorker: (workerId: string) => void;
  }

  interface Props {
    turn: ChatTurn;
    /** Position in the thread (drives the entrance stagger). */
    index: number;
    /** The session is still loading: stagger the entrance. */
    entering: boolean;
    /** No run and no history action in flight: the action row may show. */
    idle: boolean;
    onCopy: (content: string) => void | Promise<void>;
    strategyLabel: (id: string) => string;
    onEdit: (turnId: number) => void | Promise<void>;
    onRewind: (turnId: number) => void | Promise<void>;
  }
  const { turn, index: i, entering, idle, onCopy, strategyLabel, onEdit, onRewind }: Props = $props();
  const TONE = { error: "bad", warn: "warn", quiet: "neutral" } as const;
  // Tags show as chips; an attached-file block in the text never renders (chat-edit-restore.ts).
  const view = $derived(userTurnView(turn));
  const workerWake = $derived(parseWorkerWakeTurn(turn.content));
  const peerMessage = $derived(parsePeerMessageTurn(turn.content));
  const botNav = getContext<BotSubAgentNavigator | undefined>("botSubAgentNavigator");
</script>

<!-- A quiet right-aligned bubble; time and actions under it (spec section 8). -->
<div
  class="chat-turn chat-turn-in msg-user"
  style:--chat-turn-delay="{entering ? Math.min(i, 8) * 40 : 0}ms"
  out:fade|local={{ duration: 140 }}
  data-testid="user-turn"
>
  {#if (turn.cancelled && !turn.runFailed) || (turn.runFailed && !turn.streaming)}
    <div class="badges">
      {#if turn.cancelled && !turn.runFailed}<Badge>stopped</Badge>{/if}
      {#if turn.runFailed && !turn.streaming}
        {@const badge = endingBadge(turn.runFailed)}
        <span data-testid="turn-ending-badge" use:tooltip={badge.title}><Badge tone={TONE[badge.tone]}>{badge.label}</Badge></span>
      {/if}
    </div>
  {/if}
  {#if workerWake}
    <button
      type="button"
      class="worker-wake-badge"
      data-testid="worker-wake-badge"
      data-worker-id={workerWake.workerId}
      use:tooltip={`Open ${workerWake.workerName} worker chat`}
      onclick={() => botNav?.openWorker(workerWake.workerId)}
    >
      <Icon name="agents" size="sm" />
      <span>
        {workerWake.kind === "question" ? "Worker question" : "Worker reported"}: {workerWake.workerName}
      </span>
    </button>
  {/if}
  {#if view.attachments.length > 0}<ChatSentAttachments attachments={view.attachments} />{/if}
  {#if peerMessage}
    <PeerMessageCard info={peerMessage} />
  {:else}
    <div class="bubble">{workerWake ? workerWake.summary : view.text}</div>
  {/if}
  <ChatTurnActions
    {turn}
    showActions={!turn.streaming && idle}
    copyText={turn.content.trim() !== "" ? turn.content : undefined}
    {onCopy}
    {strategyLabel}
    actions={[
      { label: "Edit message", icon: "edit", run: () => onEdit(turn.id) },
      { label: "Rewind to here (removes this and everything after)", icon: "undo", run: () => onRewind(turn.id) },
    ]}
  />
</div>

<style>
  .msg-user { justify-self: end; max-width: 78%; display: grid; gap: 6px; justify-items: end; }
  .badges { display: flex; gap: 6px; }
  .bubble {
    padding: 10px 14px;
    border-radius: var(--cortex-r-panel) var(--cortex-r-panel) 4px var(--cortex-r-panel);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    font-size: var(--cortex-t-md);
    line-height: var(--cortex-lh-read);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .worker-wake-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid var(--cortex-line-strong);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
  }
  .worker-wake-badge:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
</style>
