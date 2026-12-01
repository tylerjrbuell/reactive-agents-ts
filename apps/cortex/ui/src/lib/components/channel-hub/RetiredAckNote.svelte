<script lang="ts">
  /**
   * One-time Hub note for routes still saved with the retired model-written acknowledgement. They run as
   * narration now; the note says so once and stays dismissed (`lib/channel-hub-ack-note.ts`).
   */
  import { ackNoteDismissed, dismissAckNote, retiredModelAckRoutes, RETIRED_ACK_NOTE } from "$lib/channel-hub-ack-note.js";
  import type { HubRouteWire } from "$lib/channel-hub.js";
  import Button from "$lib/components/kit/Button.svelte";

  interface Props {
    routes: readonly HubRouteWire[];
  }
  let { routes }: Props = $props();

  let dismissed = $state(ackNoteDismissed());
  const affected = $derived(retiredModelAckRoutes(routes));
  const dismiss = () => {
    dismissAckNote();
    dismissed = true;
  };
</script>

{#if affected.length > 0 && !dismissed}
  <div class="note" role="status">
    <p>{RETIRED_ACK_NOTE} <span class="ids">Routes: {affected.join(", ")}.</span></p>
    <Button size="sm" onclick={dismiss}>Dismiss</Button>
  </div>
{/if}

<style>
  .note { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--cortex-warn) 35%, transparent); border-radius: var(--cortex-r-ctl); background: var(--cortex-warn-tint); }
  .note p { margin: 0; color: var(--cortex-text); font-size: var(--cortex-t-sm); }
  .ids { font-family: var(--cortex-font-data); }
</style>
