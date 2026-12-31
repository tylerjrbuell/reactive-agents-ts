<script lang="ts">
  /**
   * The receipt of a run: graded evidence about how the answer was produced. Shows the verdict
   * (which grades the run's evidence trail, never whether the answer is true), the verifier's
   * verdict or that it did not run, how the run ended, the tools used, declared deliverables,
   * each harness intervention, recovered tool effects, provenance, the signature state, and a
   * copy action for the raw JSON. A run with no receipt shows an empty state.
   *
   * The card makes no request and checks no signature: pass the receipt (`AgentResult.receipt`,
   * `StreamCompleted.receipt`, or a stored copy) and, when you verified it, the result as
   * `signature`. A signed receipt without that reads "Signed, not checked". Every rule comes from
   * ui-core (`receiptViewOf`).
   *
   * Customise with `labels` (headings and button text), `onCopy` (replaces the clipboard write)
   * and `class`. Hooks: `data-ra-receipt`, `data-state`, `data-verdict`, `data-signature`,
   * `data-tone` on graded lines, `data-action="copy"`, `data-testid`.
   */
  import type { Snippet } from "svelte";
  import { DEFAULT_RECEIPT_LABELS, countLabelParts, receiptViewOf, type ReceiptCardLabels, type ReceiptRow, type ReceiptSignatureState } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";

  interface Props {
    /** The receipt, or `null` / `undefined` when the run has none. */
    receipt: unknown;
    /** The result of checking the signature (the runtime's `verifyReceipt`, or a server's answer). */
    signature?: ReceiptSignatureState | undefined;
    /** The copy at hand had a secret value removed by its keeper: a signed one then cannot match its signature, and the card says so. */
    redacted?: boolean;
    /** Why there is no receipt, in the host's words (shown in the empty state). */
    noneReason?: string | undefined;
    /** Tool names invoked during the turn (including meta-tools such as `activate-skill`). */
    invokedTools?: readonly string[] | undefined;
    /** Tool call records from the turn (used to summarize succeeded meta-tools when external `toolsUsed` is empty). */
    invokedToolCalls?: ReadonlyArray<{ readonly name?: string; readonly status?: string; readonly error?: string }> | undefined;
    labels?: Partial<ReceiptCardLabels>;
    /** Replaces the clipboard write of the copy action: receives the raw JSON. */
    onCopy?: ((json: string) => void) | undefined;
    /** Optional deterministic checks panel rendered directly below the verdict header and above Provenance/Signature. */
    checks?: Snippet;
    class?: string;
  }

  const { receipt, signature, redacted = false, noneReason, invokedTools, invokedToolCalls, labels: labelsProp, onCopy, checks, class: className = "" }: Props = $props();

  const labels = $derived({ ...DEFAULT_RECEIPT_LABELS, ...labelsProp });
  const view = $derived(
    receiptViewOf(receipt, {
      ...(signature !== undefined ? { signature } : {}),
      ...(redacted ? { redacted } : {}),
      ...(noneReason !== undefined ? { noneReason } : {}),
      ...(invokedTools !== undefined ? { invokedTools } : {}),
      ...(invokedToolCalls !== undefined ? { invokedToolCalls } : {}),
    }),
  );
  let copied = $state(false);

  async function copy(json: string): Promise<void> {
    if (onCopy) onCopy(json);
    else {
      try {
        await navigator.clipboard.writeText(json);
      } catch {
        // No clipboard (insecure origin, denied permission): the raw JSON is on the card to select.
        return;
      }
    }
    copied = true;
    setTimeout(() => (copied = false), 1600);
  }
</script>

{#snippet rowList(rows: readonly ReceiptRow[])}
  <dl class="rows">
    {#each rows as row (row.id)}
      <div class="row" data-row={row.id} data-tone={row.tone}>
        <dt>{row.label}</dt>
        <dd>
          <span class={row.mono ? "mono" : ""}>{row.value}</span>
          {#if row.detail}<span class="detail">{row.detail}</span>{/if}
        </dd>
      </div>
    {/each}
  </dl>
{/snippet}

{#if view.state !== "present"}
  <div class="card {className}" data-ra-receipt data-state={view.state} data-testid="receipt-card">
    <p class="h">{labels.heading}</p>
    <p class="empty-title">{view.title}</p>
    <p class="detail">{view.detail}</p>
  </div>
{:else}
  <div
    class="card {className}"
    data-ra-receipt
    data-state="present"
    data-verdict={view.verdict.value}
    data-signature={view.signature.state}
    data-testid="receipt-card"
  >
    <header class="head">
      <div>
        <p class="h">{labels.heading}</p>
        <p class="sub">{labels.sub}</p>
      </div>
      <span class="verdict" data-tone={view.verdict.tone} data-testid="receipt-verdict">
        <span class="dot" aria-hidden="true"></span>{view.verdict.label}
      </span>
    </header>
    <p class="meaning" data-testid="receipt-meaning">{view.verdict.meaning}</p>
    {#if view.verdict.confidencePct !== undefined}
      <p class="conf">
        {labels.confidence} <span class="mono">{view.verdict.confidencePct}%</span>
        <span class="detail">{labels.confidenceOf}{#if view.verdict.method}{" "}({view.verdict.method}){/if}</span>
      </p>
    {/if}

    {#if checks}
      {@render checks()}
    {/if}

    {@render rowList(view.rows)}

    <section data-section="tools">
      <p class="legend">
        {labels.tools}{#if view.tools.ok !== undefined && view.tools.failed !== undefined}
          {@const ok = countLabelParts(labels.callsOk, view.tools.ok)}
          {@const failed = countLabelParts(labels.callsFailed, view.tools.failed)}
          <span class="detail">{ok.before}<span class="mono">{ok.count}</span>{ok.after}, {failed.before}<span class="mono">{failed.count}</span>{failed.after}</span>
        {/if}
      </p>
      {#if view.tools.used.length > 0}
        <ul class="chips">
          {#each view.tools.used as tool (tool)}<li class="mono">{tool}</li>{/each}
        </ul>
      {:else if view.tools.metaSummary}
        <ul class="chips" data-testid="receipt-meta-tools">
          <li class="mono meta-chip">{view.tools.metaSummary}</li>
        </ul>
      {:else}
        <p class="detail">{labels.noTools}</p>
      {/if}
    </section>

    {#if view.deliverables.length > 0}
      <section data-section="deliverables">
        <p class="legend">{labels.deliverables}</p>
        <ul class="items">
          {#each view.deliverables as d, i (i)}
            <li data-tone={d.produced ? "ok" : "warn"} data-produced={d.produced}>
              <span class="mark">{d.produced ? labels.produced : labels.missing}</span>
              <span class="mono">{d.spec}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if view.interventions.length > 0}
      <section data-section="interventions">
        <p class="legend">{labels.interventions} <span class="mono">{view.interventions.length}</span></p>
        <ul class="items">
          {#each view.interventions as it (it.id)}
            <li class="stack">
              <span>
                <span class="mono">{it.actor}</span>
                {#if it.authorityClass}<span class="tag">{it.authorityClass}</span>{/if}
                {#if it.iteration !== undefined}<span class="detail">{labels.iteration} {it.iteration}</span>{/if}
              </span>
              {#if it.whatChanged}<span>{it.whatChanged}</span>{/if}
              {#if it.evidence}<span class="detail">{labels.evidence}: {it.evidence}</span>{/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if view.effects.length > 0}
      <section data-section="effects">
        <p class="legend">{labels.effects}</p>
        <ul class="items">
          {#each view.effects as e (e.id)}
            <li class="stack">
              <span>
                <span class="mono">{e.toolName}</span> <span class="tag">{e.status}</span>
                {#if e.iteration !== undefined}<span class="detail">{labels.iteration} {e.iteration}</span>{/if}
              </span>
              {#if e.meaning}<span class="detail">{e.meaning}</span>{/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if view.provenance.length > 0}
      <section data-section="provenance">
        <p class="legend">{labels.provenance}</p>
        {@render rowList(view.provenance)}
      </section>
    {/if}

    <section data-section="signature">
      <p class="legend">{labels.signature}</p>
      <p class="sig" data-tone={view.signature.tone} data-testid="receipt-signature">
        <span class="dot" aria-hidden="true"></span>{view.signature.label}{#if view.signature.alg}{" "}<span class="mono">{view.signature.alg}</span>{/if}
      </p>
      <p class="detail">{view.signature.detail}</p>
    </section>

    <p class="foot" data-testid="receipt-footnote">{view.footnote}</p>

    <div class="acts">
      <RaButton variant="ghost" data-action="copy" onclick={() => void copy(view.rawJson)}>{copied ? labels.copied : labels.copy}</RaButton>
      <span class="sr" aria-live="polite">{copied ? labels.copied : ""}</span>
    </div>
    <details class="raw">
      <summary>{labels.showRaw}</summary>
      <pre class="mono" data-testid="receipt-raw">{view.rawJson}</pre>
    </details>
  </div>
{/if}

<style>
  .card {
    display: grid;
    gap: 12px;
    max-width: var(--ra-measure);
    font-family: var(--ra-font);
    font-size: var(--ra-text-sm);
    color: var(--ra-fg);
  }
  p, dl, dd, ul { margin: 0; padding: 0; }
  ul { list-style: none; }
  section { display: grid; gap: 6px; }
  .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .h { font-weight: 600; }
  .sub, .detail, .legend { color: var(--ra-fg-subtle); font-size: var(--ra-text-xs); }
  .legend { font-weight: 500; color: var(--ra-fg-muted); display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
  .empty-title { color: var(--ra-fg); }
  .mono { font-family: var(--ra-font-mono); font-size: var(--ra-text-xs); overflow-wrap: anywhere; }
  .verdict, .sig { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; white-space: nowrap; }
  .dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: currentColor; }
  [data-tone="ok"] { color: var(--ra-ok); }
  [data-tone="warn"] { color: var(--ra-warn); }
  [data-tone="bad"] { color: var(--ra-bad); }
  [data-tone="neutral"] { color: var(--ra-fg-muted); }
  .meaning { color: var(--ra-fg); }
  .conf { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; }
  .rows { display: grid; gap: 6px; }
  .row { display: grid; grid-template-columns: minmax(7rem, 10rem) 1fr; gap: 8px; }
  .row dt { color: var(--ra-fg-subtle); font-size: var(--ra-text-xs); }
  .row dd { display: grid; gap: 2px; }
  .row .detail, .stack .detail, section > .detail, .items span:not(.mark):not(.tag) { color: var(--ra-fg-muted); }
  .row[data-tone="ok"] dd > :first-child { color: var(--ra-ok); }
  .row[data-tone="warn"] dd > :first-child { color: var(--ra-warn); }
  .row[data-tone="bad"] dd > :first-child { color: var(--ra-bad); }
  .row[data-tone] dt { color: var(--ra-fg-subtle); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chips li, .tag {
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    padding: 1px 6px;
    color: var(--ra-fg-muted);
    font-size: var(--ra-text-xs);
  }
  .chips li.meta-chip {
    border-color: var(--ra-border);
    background: var(--ra-surface-raised);
    color: var(--ra-fg-subtle);
  }
  .items { display: grid; gap: 6px; }
  .items li { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
  .items li.stack { display: grid; gap: 2px; }
  .stack > span:first-child { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
  .mark { font-weight: 600; font-size: var(--ra-text-xs); }
  .foot { border-top: 1px solid var(--ra-border); padding-top: 10px; color: var(--ra-fg-muted); font-size: var(--ra-text-xs); }
  .acts { display: flex; align-items: center; gap: 8px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .raw summary { cursor: pointer; color: var(--ra-fg-muted); font-size: var(--ra-text-xs); }
  .raw summary:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; }
  .raw pre {
    margin: 8px 0 0;
    padding: 10px;
    max-height: 22rem;
    overflow: auto;
    border: 1px solid var(--ra-border);
    border-radius: var(--ra-radius);
    background: var(--ra-surface-raised);
    color: var(--ra-fg);
    white-space: pre-wrap;
  }
</style>
