<script lang="ts">
  /**
   * The parameters of a gated tool call, shown once: one quiet row per argument (long values clipped
   * to a line) and, when a row loses something (a long, multi-line or nested value), a toggle that
   * swaps the rows for the full text. Summary and full text are never visible together. `mask`
   * redacts credential-shaped text in both. Hooks: `data-testid` `approval-params`,
   * `approval-params-full`, `approval-params-toggle`.
   */
  import { approvalArgRows, approvalArgsNeedDetail, approvalFullArgs, type ParamMask } from "@reactive-agents/ui-core";
  import { DEFAULT_APPROVAL_LABELS } from "@reactive-agents/ui-core";

  interface Props {
    args: unknown;
    /** Start with the full parameters shown instead of the summary rows. */
    open?: boolean;
    /** Redacts text before it is shown. Default: values are shown as they are. */
    mask?: ParamMask | undefined;
    /** Text of the toggle in each state. */
    labels?: { showFull?: string; showSummary?: string };
  }
  const { args, open = false, mask, labels }: Props = $props();

  const rows = $derived(approvalArgRows(args, mask));
  const detail = $derived(approvalArgsNeedDetail(args) ? approvalFullArgs(args, mask) : "");
  // svelte-ignore state_referenced_locally: the initial state only; the person owns it after
  let expanded = $state(open);
  const showFull = $derived(expanded && detail !== "");
</script>

{#if rows.length > 0}
  {#if showFull}
    <pre data-testid="approval-params-full">{detail}</pre>
  {:else}
    <dl class="args" data-testid="approval-params">
      {#each rows as row (row.key)}
        <dt>{row.key}</dt>
        <dd>{row.value}</dd>
      {/each}
    </dl>
  {/if}
  {#if detail !== ""}
    <button type="button" class="toggle" aria-expanded={showFull} data-testid="approval-params-toggle" onclick={() => (expanded = !expanded)}>
      {showFull ? (labels?.showSummary ?? DEFAULT_APPROVAL_LABELS.showSummary) : (labels?.showFull ?? DEFAULT_APPROVAL_LABELS.showFull)}
    </button>
  {/if}
{/if}

<style>
  .args { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; margin: 0; font-family: var(--ra-font-mono); font-size: var(--ra-text-2xs); }
  dt { color: var(--ra-fg-subtle); }
  dd { margin: 0; min-width: 0; overflow-wrap: anywhere; color: var(--ra-fg); }
  .toggle { width: fit-content; padding: 0; border: 0; background: none; font: inherit; font-size: var(--ra-text-xs); color: var(--ra-fg-subtle); cursor: pointer; }
  .toggle:hover { color: var(--ra-fg-muted); }
  .toggle:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; border-radius: 4px; }
  pre {
    margin: 0;
    max-height: 16rem;
    overflow: auto;
    padding: 8px 10px;
    border-radius: var(--ra-radius-panel, var(--ra-radius));
    background: var(--ra-surface-raised);
    font-family: var(--ra-font-mono);
    font-size: var(--ra-text-2xs);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--ra-fg);
  }
</style>
