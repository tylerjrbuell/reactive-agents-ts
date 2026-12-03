<script lang="ts">
  /**
   * The Receipt section of the chat inspector's Run trace tab: the receipt of the turn's run
   * (graded evidence about how the answer was produced), drawn by the same `ReceiptCard` the run
   * view uses. The stored copy is read from `GET /api/runs/:runId/receipt` by the turn's run id
   * and carries the server's signature check; until it answers, a live turn shows the receipt its
   * stream carried, whose signature nobody checked here (a signed one reads "Signed, not
   * checked"). A turn with no receipt shows the empty state with the reason. Rules:
   * `lib/chat-receipt.ts`.
   */
  import { ReceiptCard } from "@reactive-agents/svelte/components";
  import { chatReceiptKey, chatReceiptState, type ReceiptTurn } from "$lib/chat-receipt.js";
  import { fetchRunReceipt, type RunReceiptResult } from "$lib/run-receipt.js";
  import { runViewHref } from "$lib/chat-export.js";

  interface Props {
    /** The assistant turn being inspected. */
    turn: (ReceiptTurn & { readonly id?: number }) | undefined;
    /** The route's answer when the host already has it (tests); otherwise the section fetches it. */
    stored?: RunReceiptResult | undefined;
  }
  const { turn, stored }: Props = $props();

  let fetched = $state<{ readonly key: string; readonly result: RunReceiptResult } | null>(null);
  let failedKey = $state("");
  const key = $derived(chatReceiptKey(turn));
  $effect(() => {
    const k = key;
    const runId = turn?.runId;
    if (stored !== undefined || k === "" || !runId) return;
    let stale = false;
    fetchRunReceipt(runId)
      .then((result) => {
        if (!stale) fetched = { key: k, result };
      })
      .catch(() => {
        if (!stale) failedKey = k;
      });
    return () => {
      stale = true;
    };
  });

  const answer = $derived(stored ?? (fetched !== null && fetched.key === key ? fetched.result : undefined));
  const view = $derived(chatReceiptState(turn, answer, failedKey !== "" && failedKey === key));
</script>

<section class="grid min-w-0 gap-2 rounded-lg border border-[color:var(--cortex-line)] bg-[var(--cortex-surface-1)] px-3 py-3" aria-label="Receipt" data-testid="chat-turn-receipt" data-kind={view.kind} data-source={view.kind === "receipt" ? view.source : undefined}>
  {#if view.kind === "loading"}
    <p class="m-0 text-[12px] text-[var(--cortex-text-2)]" role="status">Loading the receipt…</p>
  {:else if view.kind === "none"}
    <ReceiptCard receipt={null} noneReason={view.reason} />
  {:else}
    <ReceiptCard receipt={view.receipt} signature={view.signature} redacted={view.redacted} />
    {#if view.note}<p class="m-0 text-[11px] text-[var(--cortex-text-3)]" data-testid="chat-receipt-note">{view.note}</p>{/if}
    {#if view.source === "live"}
      <p class="m-0 text-[11px] text-[var(--cortex-text-3)]" data-testid="chat-receipt-live-note">From this turn's stream. The stored copy and its signature check appear once the run is saved.</p>
    {/if}
    {#if turn?.runId}
      <p class="m-0 text-[11px] text-[var(--cortex-text-3)]">
        Run <a class="font-mono text-[var(--cortex-accent)] underline underline-offset-2" href={runViewHref(turn.runId)}>{turn.runId}</a>
      </p>
    {/if}
  {/if}
</section>
