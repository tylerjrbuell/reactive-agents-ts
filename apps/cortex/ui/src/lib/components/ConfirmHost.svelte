<script lang="ts">
  import ConfirmModal from "$lib/components/ConfirmModal.svelte";
  import { pendingConfirm, settleConfirm } from "$lib/stores/confirm-store.js";

  // Escape cancels the open dialog, matching the backdrop click. Listens in the capture phase: a
  // bubbling listener saw the very Esc that made an overlay open this confirm (and cancelled it at
  // once), and an Esc with the confirm open reached the overlay beneath it instead of the confirm.
  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && $pendingConfirm) {
      e.preventDefault();
      e.stopPropagation();
      settleConfirm(false);
    }
  }
</script>

<svelte:window onkeydowncapture={onKeydown} />

{#if $pendingConfirm}
  <ConfirmModal
    title={$pendingConfirm.title}
    message={$pendingConfirm.message}
    confirmLabel={$pendingConfirm.confirmLabel ?? "Confirm"}
    cancelLabel={$pendingConfirm.cancelLabel ?? "Cancel"}
    confirmVariant={$pendingConfirm.variant ?? "danger"}
    onConfirm={() => settleConfirm(true)}
    onCancel={() => settleConfirm(false)}
  />
{/if}
