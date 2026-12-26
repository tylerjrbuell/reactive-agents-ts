<script lang="ts">
  // "Deny and stop" under an approval card. Deny tells the agent no and the turn goes on (the agent
  // may try something else or ask again); this ends the turn: the gate is dropped, the run stops and
  // nothing further is asked of the model. The host sends the request (`onStop`) and shows its result;
  // the card itself (`ApprovalCard`) stays the framework's.
  import { RaButton } from "@reactive-agents/svelte/components";

  interface Props {
    /** Ends the turn. Resolves with the reason it was refused, or nothing when it was taken. */
    onStop: () => Promise<string | undefined>;
    /** True while another decision on this card is in flight. */
    disabled?: boolean;
  }
  const { onStop, disabled = false }: Props = $props();

  let busy = $state(false);
  let error = $state<string | undefined>(undefined);

  async function stop(): Promise<void> {
    busy = true;
    error = undefined;
    error = await onStop();
    busy = false;
  }
</script>

<div class="stop" data-testid="approval-stop">
  <RaButton variant="danger" data-action="deny-stop" disabled={busy || disabled} onclick={() => void stop()}>
    {busy ? "Stopping…" : "Deny and stop"}
  </RaButton>
  <span class="hint">Deny lets the turn go on. Deny and stop ends it.</span>
  {#if error}<span class="err" role="alert">{error}</span>{/if}
</div>

<style>
  .stop { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-left: 20px; }
  .hint { font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .err { font-size: var(--cortex-t-sm); color: var(--ra-bad); overflow-wrap: anywhere; }
</style>
