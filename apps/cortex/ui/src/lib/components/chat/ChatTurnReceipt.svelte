<script lang="ts">
  /**
   * The Receipt section of the chat inspector's Run trace tab: the receipt of the turn's run
   * (graded evidence about how the answer was produced), drawn by the same `ReceiptCard` the run
   * view uses. The stored copy is read from `GET /api/runs/:runId/receipt` by the turn's run id
   * and carries the server's signature check; until it answers, a live turn shows the receipt its
   * stream carried, whose signature nobody checked here (a signed one reads "Signed, not
   * checked"). A turn with no receipt shows the empty state with the reason. Rules:
   * `lib/chat-receipt.ts`.
   *
   * The section follows the run, not the turn id: when the chat store swaps the live turn for the
   * server's row (same run, another turn id, no live receipt) the card it showed stays until the
   * stored copy answers. The host must not remount it per turn id.
   */
  import { ReceiptCard } from "@reactive-agents/svelte/components";
  import ReceiptChecksPanel from "$lib/components/receipt/ReceiptChecksPanel.svelte";
  import { chatReceiptKey, chatReceiptRunId, chatReceiptState, holdLiveReceipt, invokedToolsOfTurn, type HeldReceipt, type ReceiptTurn } from "$lib/chat-receipt.js";
  import { fetchRunReceipt, type RunReceiptResult } from "$lib/run-receipt.js";
  import { runViewHref } from "$lib/chat-export.js";

  interface Props {
    /** The assistant turn being inspected. */
    turn: ReceiptTurn | undefined;
    /** The route's answer when the host already has it (tests); otherwise the section fetches it. */
    stored?: RunReceiptResult | undefined;
  }
  const { turn, stored }: Props = $props();

  // Answers and failures are kept by run id, so the one for this run outlives the turn swap.
  let fetched = $state<{ readonly runId: string; readonly result: RunReceiptResult } | null>(null);
  let failedRunId = $state("");
  const runId = $derived(chatReceiptRunId(turn));
  const key = $derived(chatReceiptKey(turn));
  $effect(() => {
    // Reads `key` and `runId` only (both strings): a new turn object for the same run starts no request.
    if (stored !== undefined || key === "") return;
    const id = runId;
    let stale = false;
    fetchRunReceipt(id)
      .then((result) => {
        if (stale) return;
        // A later read with no receipt never takes back a stored copy already shown for this run.
        if (result.receipt === null && fetched?.runId === id && fetched.result.receipt !== null) return;
        fetched = { runId: id, result };
        failedRunId = "";
      })
      .catch(() => {
        if (!stale) failedRunId = id;
      });
    return () => {
      stale = true;
    };
  });

  const answer = $derived(stored ?? (fetched !== null && fetched.runId === runId ? fetched.result : undefined));
  const invokedTools = $derived(invokedToolsOfTurn(turn));
  // Not reactive state: the last live receipt seen, read only while computing `view`.
  let held: HeldReceipt | undefined;
  const view = $derived.by(() => {
    held = holdLiveReceipt(held, turn);
    return chatReceiptState(turn, answer, failedRunId !== "" && failedRunId === runId, held);
  });
</script>

<section class="grid min-w-0 gap-2 rounded-lg border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-1)] px-3 py-3" aria-label="Receipt" data-testid="chat-turn-receipt" data-kind={view.kind} data-source={view.kind === "receipt" ? view.source : undefined}>
  {#if view.kind === "loading"}
    <p class="m-0 text-[12px] text-[var(--cortex-text-2)]" role="status">Loading the receipt…</p>
  {:else if view.kind === "none"}
    <ReceiptCard receipt={null} noneReason={view.reason} />
  {:else}
    <ReceiptCard receipt={view.receipt} signature={view.signature} redacted={view.redacted} {invokedTools} invokedToolCalls={turn?.toolCalls}>
      {#snippet checks()}
        <ReceiptChecksPanel receipt={view.receipt} {invokedTools} />
      {/snippet}
    </ReceiptCard>
    {#if view.note}<p class="m-0 text-[11px] text-[var(--cortex-text-3)]" data-testid="chat-receipt-note">{view.note}</p>{/if}
    {#if view.source === "live"}
      <p class="m-0 text-[11px] text-[var(--cortex-text-3)]" data-testid="chat-receipt-live-note">From this turn's stream. The stored copy and its signature check appear once the run is saved.</p>
    {/if}
    {#if runId !== ""}
      <p class="m-0 text-[11px] text-[var(--cortex-text-3)]">
        Run <a class="font-mono text-[var(--cortex-accent)] underline underline-offset-2" href={runViewHref(runId)}>{runId}</a>
      </p>
    {/if}
  {/if}
</section>
