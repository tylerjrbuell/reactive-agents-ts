<script lang="ts">
  /**
   * Session-scoped host rendering inline `OpOfferCard` items inside `ChatThread`.
   * Syncs initial offers from `GET /api/ops/offers?sessionId=...` and stays live
   * via `opOffersStore` (updated by `+layout.svelte` on WS `cortex.offer.*` frames).
   */
  import { opOffersStore } from "$lib/stores/op-offers.js";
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
    $opOffersStore.offers.filter(
      (offer) => offer.sessionId === undefined || offer.sessionId === sessionId,
    ),
  );
</script>

{#if offers.length > 0}
  <div class="op-offers-host" data-testid="chat-op-offers">
    {#each offers as offer (offer.offerId)}
      <OpOfferCard
        {offer}
        busy={$opOffersStore.busy.includes(offer.offerId)}
        onAccept={(id) => void opOffersStore.accept(id)}
        onDismiss={(id) => void opOffersStore.dismiss(id)}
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
