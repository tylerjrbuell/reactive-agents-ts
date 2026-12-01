<script lang="ts">
  /**
   * The line above the composer footer while a chat Stop / Pause settles: why it is still waiting (a running
   * tool; the framework cuts a model call at once) with Terminate, the way out that cuts the tool too, and,
   * once the run honours it, "Stopped in 230 ms" from the framework's own latency. Rules: `stores/chat-control.ts`.
   */
  import { chatStore } from "$lib/stores/chat-store.js";
  import { interruptPhase } from "$lib/stores/chat-interrupt.js";
  import { requestTurnStopAnswer } from "$lib/stores/chat-stream.js";
  import { canTerminate, chatApplied, chatAppliedNote, chatPendingNote, hasRunningTool } from "$lib/stores/chat-control.js";

  let since = $state(0);
  let now = $state(0);
  let terminating = $state(false);

  // Time the wait from the phase's start; tick only while pending.
  $effect(() => {
    if ($interruptPhase === "idle") {
      terminating = false;
      return;
    }
    since = Date.now();
    now = since;
    const timer = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(timer);
  });

  const toolRunning = $derived(hasRunningTool($chatStore.activeTurns));
  const note = $derived(chatPendingNote($interruptPhase, now - since, toolRunning));
  const offer = $derived(canTerminate($interruptPhase, toolRunning) && now - since >= 1_500);

  async function terminate(): Promise<void> {
    const sid = $chatStore.activeSessionId;
    if (!sid || terminating) return;
    terminating = true;
    await requestTurnStopAnswer(sid);
  }
</script>

{#if $interruptPhase !== "idle" && (note !== null || offer)}
  <p class="note" role="status">
    {#if note}<span>{note}</span>{/if}
    {#if offer}
      <button type="button" class="term" disabled={terminating} onclick={() => void terminate()}>{terminating ? "Terminating…" : "Terminate"}</button>
    {/if}
  </p>
{:else if $chatApplied}
  <p class="note" role="status">{chatAppliedNote($chatApplied)}</p>
{/if}

<style>
  .note {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0;
    padding: 4px 12px;
    font-size: var(--cortex-fs-sm, 12px);
    color: var(--cortex-text-2);
  }
  .term {
    padding: 2px 10px;
    font: inherit;
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    cursor: pointer;
  }
  .term:disabled { opacity: 0.5; cursor: default; }
</style>
