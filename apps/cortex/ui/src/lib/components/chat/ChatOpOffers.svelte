<script lang="ts">
  /**
   * Session-scoped host rendering inline pending `OpOfferCard` items inside `ChatThread`.
   * Syncs initial offers from `GET /api/ops/offers?sessionId=...` and stays live
   * via `opOffersStore` (updated by `+layout.svelte` on WS `cortex.offer.*` frames).
   * Settled (accepted/dismissed) offers drop immediately from chat and persist across reloads.
   */
  import {
    formatOfferCreatedToast,
    isOfferVisible,
    opOffersStore,
  } from "$lib/stores/op-offers.js";
  import { toast } from "$lib/stores/toast-store.js";
  import OpOfferCard from "./OpOfferCard.svelte";

  interface Props {
    sessionId: string;
  }

  const { sessionId }: Props = $props();

  $effect(() => {
    const sid = sessionId;
    if (!sid) {
      opOffersStore.reset(null);
      return;
    }
    void opOffersStore.load(sid).catch(() => {});
  });

  const offers = $derived(
    $opOffersStore.offers.filter((offer) =>
      isOfferVisible(offer, $opOffersStore.settledIds, sessionId),
    ),
  );

  async function handleAccept(
    offerId: string,
    editedInput: Record<string, unknown>,
  ): Promise<void> {
    const res = await opOffersStore.accept(offerId, editedInput);
    if (res.ok) {
      toast.success(formatOfferCreatedToast(res.offer));
    }
  }

  async function handleDismiss(offerId: string): Promise<void> {
    await opOffersStore.dismiss(offerId);
  }
</script>

{#if offers.length > 0}
  <div class="op-offers-host" data-testid="chat-op-offers">
    {#each offers as offer (offer.offerId)}
      <OpOfferCard
        {offer}
        busy={$opOffersStore.busy.includes(offer.offerId)}
        onAccept={handleAccept}
        onDismiss={handleDismiss}
      />
    {/each}
  </div>
{/if}

<style>
  .op-offers-host {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    min-width: 0;
  }
</style>
