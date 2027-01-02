<script lang="ts">
  /**
   * Compact 1-line-clamped turn receipt pill showing honest grounding & deterministic Check
   * verification tier (`Verified · N checks`, `Tool-backed`, `Partially grounded`,
   * `Refused by policy`, `Ungrounded`). Clicking opens the Unified Inspector to the Receipt tab.
   */
  import { storedReceiptOf } from "$lib/answer-flag.js";
  import { shouldFetchRunReceipt } from "$lib/run-receipt.js";
  import { turnReceiptPillOf, type PillToolCallLike } from "$lib/turn-receipt-pill.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    /** The run id for this turn; empty while streaming or when no run started. */
    runId?: string;
    /** Live turn receipt when already available (avoids extra fetch). */
    receipt?: Record<string, unknown>;
    /** Turn tool calls for policy refusal detection (`failureKind === "refused"`). */
    toolCalls?: readonly PillToolCallLike[];
    /** True while the turn is still streaming (pill stays hidden). */
    streaming?: boolean;
    /** True when an earlier turn in the same session was tool-grounded or delivered an AgentMessageCard. */
    priorGrounded?: boolean;
    /** Reload key for stored receipt fetch. */
    reloadKey?: string;
    /** Opens the Unified Inspector to the Receipt tab. */
    onOpenReceipt?: () => void;
  }
  const { runId = "", receipt, toolCalls, streaming = false, priorGrounded = false, reloadKey, onOpenReceipt }: Props = $props();

  let fetched = $state<{ readonly runId: string; readonly receipt: Record<string, unknown> } | null>(null);
  $effect(() => {
    void reloadKey;
    const id = runId;
    if (streaming || receipt !== undefined || !shouldFetchRunReceipt(id, reloadKey)) return;
    let stale = false;
    storedReceiptOf(id)
      .then((r) => {
        if (!stale && r !== null) fetched = { runId: id, receipt: r };
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  });

  const activeReceipt = $derived(
    receipt ?? (fetched !== null && fetched.runId === runId ? fetched.receipt : undefined),
  );
  const pill = $derived(turnReceiptPillOf({ receipt: activeReceipt, toolCalls, streaming, priorGrounded }));
  const iconName = $derived(
    pill?.tier === "verified"
      ? "check"
      : pill?.tier === "tool-backed"
        ? "tool"
        : pill?.tier === "refused"
          ? "x"
          : pill?.tier === "conversation"
            ? "chat"
            : "alert",
  );
</script>

{#if pill}
  <div class="pill-wrap">
    <button
      type="button"
      class="receipt-pill"
      data-testid="turn-receipt-pill"
      data-tier={pill.tier}
      data-tone={pill.tone}
      use:tooltip={pill.title}
      onclick={() => onOpenReceipt?.()}
    >
      <span class="pill-ic" aria-hidden="true"><Icon name={iconName} size="sm" /></span>
      <span class="pill-label">{pill.label}</span>
    </button>
  </div>
{/if}

<style>
  .pill-wrap {
    display: flex;
    align-items: center;
    min-width: 0;
    max-width: 100%;
  }
  .receipt-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    max-width: 100%;
    height: 24px;
    padding: 0 9px;
    border: 1px solid var(--cortex-line);
    border-radius: 999px;
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
    transition: border-color var(--cortex-d-fast) ease, background var(--cortex-d-fast) ease;
  }
  .receipt-pill:hover { border-color: var(--cortex-line-strong); }
  .receipt-pill:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .receipt-pill[data-tone="ok"] {
    background: var(--cortex-ok-tint);
    border-color: color-mix(in srgb, var(--cortex-ok) 35%, var(--cortex-line));
    color: var(--cortex-ok);
  }
  .receipt-pill[data-tone="warn"] {
    background: var(--cortex-warn-tint);
    border-color: color-mix(in srgb, var(--cortex-warn) 35%, var(--cortex-line));
    color: var(--cortex-warn);
  }
  .receipt-pill[data-tone="bad"] {
    background: var(--cortex-bad-tint);
    border-color: color-mix(in srgb, var(--cortex-bad) 40%, var(--cortex-line));
    color: var(--cortex-bad);
  }
  .pill-ic { display: inline-flex; flex: 0 0 auto; align-items: center; }
  .pill-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
