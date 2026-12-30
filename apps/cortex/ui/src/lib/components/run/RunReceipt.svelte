<script lang="ts">
  /**
   * The Receipt tab of the run inspector: the receipt Cortex kept for this run (graded evidence
   * about how the answer was produced), drawn by the framework's `ReceiptCard`. The signature
   * state is the server's check (`GET /api/runs/:runId/receipt`), made on every read. A run with
   * no stored receipt (still going, paused, broke before it finished, or recorded before receipts
   * were kept) shows the card's empty state. Client and reload rule: `lib/run-receipt.ts`.
   */
  import { ReceiptCard } from "@reactive-agents/svelte/components";
  import ReceiptChecksPanel from "$lib/components/receipt/ReceiptChecksPanel.svelte";
  import { fetchRunReceipt, shouldFetchRunReceipt, type RunReceiptResult } from "$lib/run-receipt.js";
  import RunAssessmentCard from "./RunAssessmentCard.svelte";

  interface Props {
    runId: string;
    /** Changes when the receipt should be read again (`receiptReloadKey`). */
    reloadKey: string;
  }
  const { runId, reloadKey }: Props = $props();

  let result = $state<RunReceiptResult | null>(null);
  let error = $state("");
  $effect(() => {
    void reloadKey;
    if (!shouldFetchRunReceipt(runId, reloadKey)) {
      result = { receipt: null };
      error = "";
      return;
    }
    let stale = false;
    fetchRunReceipt(runId)
      .then((r) => {
        if (stale) return;
        result = r;
        error = "";
      })
      .catch((e: unknown) => {
        if (!stale) error = e instanceof Error ? e.message : String(e);
      });
    return () => {
      stale = true;
    };
  });
</script>

<section class="receipt" aria-label="Run receipt" data-testid="run-receipt">
  <RunAssessmentCard {runId} {reloadKey} />
  {#if error}
    <p class="note" role="alert">The receipt could not be loaded: {error}</p>
  {:else if result === null}
    <p class="note" aria-live="polite">Loading the receipt…</p>
  {:else if result.receipt === null}
    <ReceiptCard receipt={null} />
  {:else}
    {@const receipt = result.receipt}
    <ReceiptCard {receipt} signature={result.signature} redacted={result.redacted}>
      {#snippet checks()}
        <ReceiptChecksPanel {receipt} />
      {/snippet}
    </ReceiptCard>
  {/if}
</section>

<style>
  .receipt { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .note { margin: 0; font-size: 12px; color: var(--cortex-text-2); }
</style>
