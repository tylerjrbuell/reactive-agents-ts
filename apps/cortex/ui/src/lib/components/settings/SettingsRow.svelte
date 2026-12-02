<script lang="ts">
  /**
   * One Settings row: the package's `FieldRow` (label and help text on the left, the control on
   * the right, stacked below 720px). `for` is the control's id so the label targets it; the help
   * text id is `${for}-hint` for `aria-describedby`. Without `for` the label is plain text (the
   * control labels itself).
   */
  import type { Snippet } from "svelte";
  import { FieldRow } from "@reactive-agents/svelte/components";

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
  }

  let { label, for: forId, description, help, control, wide = false }: Props = $props();
</script>

<FieldRow {label} for={forId} {description} {help} {control} {wide} />
