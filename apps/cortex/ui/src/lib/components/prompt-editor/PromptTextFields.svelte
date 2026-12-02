<script lang="ts">
  /**
   * The prompt's text fields, written once for both editors (the Lab drawer and the picker's inline
   * edit): name, the prompt body with a live size count, and the detected `{{variables}}`. `aside`
   * renders beside the name (the drawer's Type select). Statistics come from `lib/prompt-editor-state.ts`.
   */
  import type { Snippet } from "svelte";
  import { bodyStats, type DraftErrors } from "$lib/prompt-editor-state.js";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";

  interface Props {
    name: string;
    body: string;
    /** Element id prefix: `<prefix>-name`, `<prefix>-body`. */
    idPrefix: string;
    /** Shown only once an action was tried. */
    errors?: DraftErrors;
    attempted?: boolean;
    rows?: number;
    bodyClass?: string;
    /** Control rendered beside the name field. */
    aside?: Snippet;
    namePlaceholder?: string;
    /** Focus the body field on mount (the inline editor). */
    focusBody?: boolean;
  }
  let {
    name = $bindable(),
    body = $bindable(),
    idPrefix,
    errors = {},
    attempted = false,
    rows = 12,
    bodyClass = "",
    aside,
    namePlaceholder = "Release notes",
    focusBody = false,
  }: Props = $props();

  const stats = $derived(bodyStats(body));
  const plural = (n: number, one: string): string => `${n.toLocaleString()} ${n === 1 ? one : `${one}s`}`;

  function focusOnMount(node: HTMLElement) {
    if (!focusBody) return;
    node.querySelector("textarea")?.focus();
  }
</script>

<div class="ptf" use:focusOnMount>
  <div class="grid" class:solo={!aside}>
    <Field id="{idPrefix}-name" label="Name" error={attempted ? errors.name : undefined}>
      <Input id="{idPrefix}-name" bind:value={name} placeholder={namePlaceholder} invalid={attempted && errors.name !== undefined} describedBy="{idPrefix}-name-error" />
    </Field>
    {@render aside?.()}
  </div>

  <div class="body-block">
    <Field id="{idPrefix}-body" label="Prompt" error={attempted ? errors.body : undefined} hint={"{{name}} placeholders resolve where templates do."}>
      <Textarea
        id="{idPrefix}-body"
        class={bodyClass}
        bind:value={body}
        {rows}
        placeholder="The prompt text"
        invalid={attempted && errors.body !== undefined}
        describedBy={attempted && errors.body ? `${idPrefix}-body-error` : `${idPrefix}-body-hint`}
      />
    </Field>
    <p class="stats" data-testid="body-stats">{plural(stats.chars, "character")} · ~{plural(stats.tokens, "token")}</p>
    {#if stats.variables.length > 0}
      <div class="vars" role="group" aria-label="Variables in this prompt">
        {#each stats.variables as v (v)}<Chip data>{`{{${v}}}`}</Chip>{/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .ptf { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .grid { display: grid; grid-template-columns: minmax(0, 1fr) 11rem; gap: 12px 16px; }
  .grid.solo { grid-template-columns: minmax(0, 1fr); }
  .body-block { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .stats { margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .vars { display: flex; flex-wrap: wrap; gap: 6px; }
  @media (max-width: 560px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
