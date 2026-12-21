<script lang="ts">
  /**
   * Inline action cards host for an assistant chat turn: renders any
   * `AutonomicCreateCard` proposals and `ConnectorOfferCard` offers extracted
   * from the turn, and lazily mounts `CreateAutonomicModal` when Edit is clicked.
   * Renders nothing for ordinary turns without card payloads.
   */
  import type { ChatTurn } from "$lib/stores/chat-store.js";
  import type { AutonomicEntry } from "$lib/autonomics.js";
  import {
    extractAutonomicProposals,
    extractConnectorOffers,
    type AutonomicDraftPrefill,
  } from "$lib/chat-inline-cards.js";
  import AutonomicCreateCard from "./AutonomicCreateCard.svelte";
  import ConnectorOfferCard from "./ConnectorOfferCard.svelte";
  import CreateAutonomicModal from "$lib/components/autonomics/CreateAutonomicModal.svelte";

  interface Props {
    turn: ChatTurn;
    fallbackProvider?: string;
    fallbackModel?: string;
  }

  const { turn, fallbackProvider = "anthropic", fallbackModel = "" }: Props = $props();

  const autonomicProposals = $derived(extractAutonomicProposals(turn));
  const connectorOffers = $derived(extractConnectorOffers(turn));
  const hasCards = $derived(autonomicProposals.length > 0 || connectorOffers.length > 0);

  let editModalOpen = $state(false);
  let editPrefill = $state<AutonomicDraftPrefill | null>(null);
  let onModalSaved = $state<((entry: AutonomicEntry) => void) | null>(null);

  function openEditModal(prefill: AutonomicDraftPrefill, onSaved: (entry: AutonomicEntry) => void): void {
    editPrefill = prefill;
    onModalSaved = onSaved;
    editModalOpen = true;
  }

  function closeEditModal(): void {
    editModalOpen = false;
    editPrefill = null;
    onModalSaved = null;
  }

  function handleModalSaved(entry: AutonomicEntry): void {
    onModalSaved?.(entry);
    closeEditModal();
  }
</script>

{#if hasCards}
  <div class="inline-cards" data-testid="chat-inline-cards">
    {#each autonomicProposals as proposal, idx (`auto-${proposal.id ?? proposal.name}-${idx}`)}
      <AutonomicCreateCard
        {proposal}
        {fallbackProvider}
        {fallbackModel}
        onEdit={openEditModal}
      />
    {/each}
    {#each connectorOffers as offer, idx (`conn-${offer.serverId ?? offer.name}-${idx}`)}
      <ConnectorOfferCard {offer} />
    {/each}
  </div>
{/if}

{#if editModalOpen}
  <CreateAutonomicModal
    open={editModalOpen}
    prefill={editPrefill}
    onclose={closeEditModal}
    onsaved={handleModalSaved}
  />
{/if}

<style>
  .inline-cards {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    min-width: 0;
  }
</style>
