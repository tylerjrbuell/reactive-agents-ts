<script lang="ts">
  /**
   * Pause beside Stop while a chat turn runs. The framework ends the durable run at its next
   * step and saves where it was (`agent.pauseRun`), so the thread then offers Continue
   * (`ChatContinueCard`). A chat without Durable runs is only stopped: the toast says so
   * instead of promising a Continue. The button is the `ControlButton` block of
   * `@reactive-agents/svelte` (pending text, disabled repeat); this file wires the chat request
   * (`requestTurnPause`, `stores/chat-stream.ts`) and the Cortex tooltip.
   */
  import { fromAction } from "svelte/attachments";
  import { ControlButton } from "@reactive-agents/svelte/components";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { chatStore } from "$lib/stores/chat-store.js";
  import { requestTurnPause } from "$lib/stores/chat-stream.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { pauseToast } from "$lib/run-controls.js";

  import { interruptPhase, interruptTurn } from "$lib/stores/chat-interrupt.js";

  /** A Pause in flight reads "Pausing…"; a Stop in flight only turns Pause off (ui-core `controlDisabled`). */
  const pending = $derived($interruptPhase === "pausing" ? "pause" : $interruptPhase === "idle" ? null : "stop");

  async function pause(): Promise<void> {
    const sid = $chatStore.activeSessionId;
    if ($interruptPhase !== "idle" || !sid) return;
    // A durable run still ending at its next step reports when the stream closes (`landed`); anything else now.
    const tell = (a: Awaited<ReturnType<typeof requestTurnPause>>): void => {
      if (!a.ok) return; // the not-accepted notice came from interruptTurn
      const t = pauseToast(a);
      if (t.tone === "success") toast.success(t.title, t.detail);
      else toast.warning(t.title, t.detail);
    };
    const answer = await interruptTurn("pausing", () => requestTurnPause(sid), tell);
    if (answer?.ok && !answer.pending) tell(answer);
  }
</script>

<ControlButton
  kind="pause"
  {pending}
  iconOnly
  class="pause"
  aria-label={$interruptPhase === "pausing" ? "Pausing reply" : "Pause reply"}
  {@attach fromAction(tooltip, () => "Pause: stop here and continue later (needs Durable runs)")}
  onclick={() => void pause()}
/>

<style>
  :global(button.ra-btn.pause) {
    justify-content: center;
    min-width: 32px;
    height: 32px;
    padding: 0 8px;
    font-size: var(--cortex-fs-sm, 12px);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    border-color: var(--cortex-line);
  }
  :global(button.ra-btn.pause:hover:not(:disabled)) { color: var(--cortex-text); border-color: var(--cortex-line-strong); }
</style>
