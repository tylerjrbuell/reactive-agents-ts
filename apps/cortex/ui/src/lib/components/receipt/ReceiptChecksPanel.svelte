<script lang="ts">
  /**
   * Deterministic `Check` evidence rows for the Unified Inspector Receipt tab
   * (`ChatTurnReceipt.svelte` and `RunReceipt.svelte`).
   *
   * Surfaces each deterministic check with its honest 3-state status (`pass` / `fail` / `refused`)
   * and concrete evidence, plus an explicit caveat whenever only weak checks ran.
   */
  import { receiptChecksOf } from "$lib/receipt-checks.js";

  interface Props {
    receipt: Record<string, unknown> | null | undefined;
    /** Tool names invoked during the turn (including meta-tools such as `activate-skill`). */
    invokedTools?: readonly string[] | undefined;
  }
  const { receipt, invokedTools }: Props = $props();

  const view = $derived(
    receiptChecksOf(receipt, invokedTools !== undefined ? { invokedTools } : undefined),
  );
  const visible = $derived(
    view.rows.length > 0 || view.caveat !== undefined || view.uncoveredClaims.length > 0,
  );
  const verdictLabel = $derived(
    view.verdict === "verified"
      ? "Verified"
      : view.verdict === "failed"
        ? "Failed"
        : view.verdict === "refused"
          ? "Refused"
          : view.verdict === "unverified"
            ? "Unverified"
            : undefined,
  );
</script>

{#if visible}
  <section
    class="checks-panel"
    aria-label="Deterministic checks"
    data-testid="receipt-checks-panel"
    data-verdict={view.verdict ?? undefined}
  >
    <header class="checks-head">
      <h4 class="checks-title">Deterministic checks</h4>
      {#if verdictLabel}
        <span class="verdict-chip" data-verdict={view.verdict}>{verdictLabel}</span>
      {/if}
    </header>

    {#if view.rows.length > 0}
      <ul class="checks-list">
        {#each view.rows as row (row.id)}
          <li class="check-row" data-testid="receipt-check-row" data-status={row.status}>
            <span class="check-status" data-status={row.status}>{row.status}</span>
            <div class="check-body">
              <span class="check-label">{row.label}</span>
              <span class="check-evidence">{row.evidence}</span>
            </div>
          </li>
        {/each}
      </ul>
    {/if}

    {#if view.uncoveredClaims.length > 0}
      <p class="checks-note" data-testid="receipt-checks-uncovered">
        Uncovered claims: <span class="mono">{view.uncoveredClaims.join(", ")}</span>
      </p>
    {/if}

    {#if view.caveat}
      <p class="checks-caveat" data-testid="receipt-checks-caveat">{view.caveat}</p>
    {/if}
  </section>
{/if}

<style>
  .checks-panel {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .checks-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .checks-title {
    margin: 0;
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .verdict-chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: var(--cortex-r-chip);
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    white-space: nowrap;
  }
  .verdict-chip[data-verdict="verified"] { background: var(--cortex-ok-tint); color: var(--cortex-ok); }
  .verdict-chip[data-verdict="unverified"] { background: var(--cortex-warn-tint); color: var(--cortex-warn); }
  .verdict-chip[data-verdict="failed"],
  .verdict-chip[data-verdict="refused"] { background: var(--cortex-bad-tint); color: var(--cortex-bad); }

  .checks-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
    min-width: 0;
  }
  .check-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: 8px;
    padding: 6px 8px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    min-width: 0;
  }
  .check-status {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 1px 6px;
    border-radius: var(--cortex-r-chip);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    font-weight: 600;
    line-height: 1.4;
    white-space: nowrap;
  }
  .check-status[data-status="pass"] { background: var(--cortex-ok-tint); color: var(--cortex-ok); }
  .check-status[data-status="fail"] { background: var(--cortex-bad-tint); color: var(--cortex-bad); }
  .check-status[data-status="refused"] { background: var(--cortex-warn-tint); color: var(--cortex-warn); }

  .check-body {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .check-label {
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
  }
  .check-evidence {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
    line-height: 1.4;
  }
  .checks-note,
  .checks-caveat {
    margin: 0;
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-2xs);
    line-height: 1.45;
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
  }
  .checks-caveat {
    padding: 6px 8px;
    border-radius: var(--cortex-r-chip);
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
  }
  .mono { font-family: var(--cortex-font-data); }
</style>
