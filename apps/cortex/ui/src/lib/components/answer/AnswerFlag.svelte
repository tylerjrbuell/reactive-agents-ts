<script lang="ts">
  /**
   * A short flag under an answer when its run's receipt says the answer is not (fully) backed by
   * the run: no tool call, a hole in the evidence trail, or a verifier that did not pass. The
   * rule is ui-core's `answerFlagOf` (it reads fields the receipt already has; the receipt has no
   * per-statement ledger, so the flag never says which statement). A grounded run, an abstention,
   * a failed run (its ending note says so) and a replay show nothing.
   *
   * The receipt comes from `receipt` (a live chat turn's own), else from the stored copy of
   * `runId` (a reloaded turn, a desk run; read once per run, `lib/answer-flag.ts`). `reloadKey`
   * asks again when the desk run's receipt may have landed (`receiptReloadKey`).
   */
  import { answerFlagOf } from "@reactive-agents/ui-core";
  import { storedReceiptOf } from "$lib/answer-flag.js";
  import { shouldFetchRunReceipt } from "$lib/run-receipt.js";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    /** The run the answer came from; empty while it streams or when the answer started no run. */
    runId?: string;
    /** The receipt the host already has (a live turn's), so nothing is fetched. */
    receipt?: Record<string, unknown>;
    /** Changes when the stored receipt should be read again. */
    reloadKey?: string;
    /** True when an earlier turn in the same session was tool-grounded or delivered an AgentMessageCard. */
    priorGrounded?: boolean;
    /** Open the receipt (the host's Receipt tab). The link is not drawn without it. */
    onOpenReceipt?: () => void;
  }
  const { runId = "", receipt, reloadKey, priorGrounded = false, onOpenReceipt }: Props = $props();

  let fetched = $state<{ readonly runId: string; readonly receipt: Record<string, unknown> } | null>(null);
  $effect(() => {
    void reloadKey;
    const id = runId;
    if (receipt !== undefined || !shouldFetchRunReceipt(id, reloadKey)) return;
    let stale = false;
    storedReceiptOf(id)
      .then((r) => {
        if (!stale && r !== null) fetched = { runId: id, receipt: r };
      })
      // The flag is a hint over the Receipt tab: a failed read shows no flag, the tab shows the error.
      .catch(() => {});
    return () => {
      stale = true;
    };
  });

  const rawFlag = $derived(answerFlagOf(receipt ?? (fetched !== null && fetched.runId === runId ? fetched.receipt : undefined)));
  const flag = $derived(rawFlag?.kind === "ungrounded" && priorGrounded ? undefined : rawFlag);
</script>

{#if flag}
  <div class="flag" role="note" data-testid="answer-flag" data-kind={flag.kind} data-tone={flag.tone}>
    <span class="ic"><Icon name="alert" size="sm" /></span>
    <span class="text"><span class="title">{flag.title}.</span> {flag.reason}</span>
    {#if onOpenReceipt}
      <button type="button" class="link" data-testid="answer-flag-receipt" onclick={onOpenReceipt}>Open receipt</button>
    {/if}
  </div>
{/if}

<style>
  .flag {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    max-width: var(--cortex-prose-measure);
    padding: 8px 12px;
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
  }
  .flag[data-tone="warn"] { background: var(--cortex-warn-tint); }
  .ic { display: inline-flex; align-self: center; color: var(--cortex-text-3); }
  .flag[data-tone="warn"] .ic { color: var(--cortex-warn); }
  .text { min-width: 0; overflow-wrap: anywhere; }
  .title { font-weight: 600; color: var(--cortex-text); }
  .link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--cortex-accent);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .link:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 2px; }
</style>
