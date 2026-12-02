<script lang="ts">
  /**
   * One settings row: label and help text on the left, the control on the right (stacked below
   * 720px). `for` is the control's id so the label targets it; the help text id is
   * `${for}-hint`, for `aria-describedby`. Without `for` the label is plain text (the control
   * labels itself). `help` replaces `description` for rich help text; `wide` gives the control a
   * wider column. Hooks: `data-ra-field-row`.
   */
  import type { Snippet } from "svelte";

  interface Props {
    label: string;
    for?: string;
    description?: string;
    /** Rich help text in place of `description` (inline code). */
    help?: Snippet;
    /** The control (select, input, badges, button). */
    control?: Snippet;
    /** Wide control column (a range with its value, a button row). */
    wide?: boolean;
    class?: string;
  }

  const { label, for: forId, description, help, control, wide = false, class: className = "" }: Props = $props();
</script>

<div class="row {className}" class:wide data-ra-field-row>
  <div class="text">
    {#if forId}
      <label class="label" for={forId}>{label}</label>
    {:else}
      <span class="label">{label}</span>
    {/if}
    {#if help}
      <p class="help" id={forId ? `${forId}-hint` : undefined}>{@render help()}</p>
    {:else if description}
      <p class="help" id={forId ? `${forId}-hint` : undefined}>{description}</p>
    {/if}
  </div>
  {#if control}<div class="control">{@render control()}</div>{/if}
</div>

<style>
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) var(--ra-field-control-width, 280px);
    gap: 16px;
    align-items: center;
    padding: 12px 16px;
    font-family: var(--ra-font);
  }
  .wide { grid-template-columns: minmax(0, 1fr) var(--ra-field-control-width-wide, 340px); }
  .text { min-width: 0; }
  .label { display: block; font-size: var(--ra-text-sm); font-weight: 500; color: var(--ra-fg); }
  .help { margin: 2px 0 0; font-size: var(--ra-text-xs); line-height: 1.45; color: var(--ra-fg-muted); }
  .help :global(code) { font-family: var(--ra-font-mono); font-size: var(--ra-text-2xs); }
  /* Wraps so a control paired with a button (a select and its Test) drops the button below on a narrow screen rather than overflowing. */
  .control { min-width: 0; display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  @media (max-width: 720px) {
    .row, .wide { grid-template-columns: minmax(0, 1fr); gap: 8px; }
    .control { justify-content: flex-start; }
  }
</style>
