<script lang="ts" generics="T">
  /**
   * A list editor for a form: the entries so far, each with a remove button, and a box to type a
   * new one (Enter or Add). The host owns the list and the rules: `onAdd(text)` gets the typed
   * text and returns `false` to reject it (the box keeps its text), `onRemove(index)` removes one,
   * `issues` marks a problem on an entry (shown under it, as an alert). The list rules
   * (`splitEntries`, `addUnique`, `removeAt`, `duplicateIssues`) are in ui-core. Entries are strings
   * by default; for another shape pass `text` (the label of an entry) and use the `item` snippet.
   *
   * Customise with snippets: `item` (the content of an entry: gets `item`, `index`, `text`,
   * `remove`, `issues`), `draftExtras` (controls between the box and Add), `below` (under the add
   * row), `empty` (when there are no entries), plus `labels`, `variant` (`chips` or `rows`),
   * `suggestions` (a datalist for the box), `icons` and `class`. Hooks: `data-ra-list-field`,
   * `data-variant`, `data-ra-list-item`.
   */
  import { issuesAt } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import { DEFAULT_LIST_FIELD_LABELS } from "@reactive-agents/ui-core";
  import type { ListFieldProps } from "./list-field.js";

  let {
    id,
    items,
    text = (i: T) => String(i),
    onAdd,
    onRemove,
    issues = [],
    draft = $bindable(""),
    variant = "chips",
    suggestions = [],
    labels: labelsProp,
    icons,
    class: className = "",
    item: itemSnippet,
    draftExtras,
    below,
    empty,
  }: ListFieldProps<T> = $props();

  const labels = $derived({ ...DEFAULT_LIST_FIELD_LABELS, ...labelsProp });

  function add(): void {
    if (draft.trim() === "") return;
    if (onAdd(draft) === false) return;
    draft = "";
  }
</script>

<div class="list {className}" data-ra-list-field data-variant={variant}>
  {#if items.length > 0}
    <ul class="items" aria-label={labels.list}>
      {#each items as it, index (`${index}:${text(it)}`)}
        {@const label = text(it)}
        {@const problems = issuesAt(issues, index)}
        {@const remove = () => onRemove(index)}
        <li class="item" data-ra-list-item>
          {#if itemSnippet}
            {@render itemSnippet({ item: it, index, text: label, remove, issues: problems })}
          {:else}
            <span class="text">{label}</span>
          {/if}
          {#if !itemSnippet}
            <button type="button" class="x" aria-label={`${labels.remove} ${label}`} data-action="remove" onclick={remove}>
              <RaIcon name="x" {icons} />
            </button>
          {/if}
          {#each problems as p (p.message)}<p class="problem" role="alert">{p.message}</p>{/each}
        </li>
      {/each}
    </ul>
  {:else if empty}
    {@render empty()}
  {/if}
  <div class="add">
    <input
      {id}
      type="text"
      class="field entry"
      placeholder={labels.placeholder}
      aria-label={labels.entry}
      list={suggestions.length > 0 ? `${id}-suggest` : undefined}
      bind:value={draft}
      onkeydown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
    />
    {#if draftExtras}{@render draftExtras()}{/if}
    <RaButton data-action="add" onclick={add}>{labels.add}</RaButton>
  </div>
  {#if below}{@render below()}{/if}
  {#if suggestions.length > 0}
    <datalist id="{id}-suggest">{#each suggestions as s (s)}<option value={s}></option>{/each}</datalist>
  {/if}
</div>

<style>
  /* `minmax(0, 1fr)`: an auto track would grow to the widest nowrap row and push past the container. */
  .list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; font-family: var(--ra-font); }
  .items { display: flex; margin: 0; padding: 0; list-style: none; }
  [data-variant="chips"] .items { flex-wrap: wrap; gap: 6px; }
  [data-variant="rows"] .items { flex-direction: column; gap: 4px; }
  .item { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
  [data-variant="chips"] .item {
    flex-wrap: nowrap;
    gap: 4px;
    height: 24px;
    padding: 0 4px 0 8px;
    border-radius: 999px;
    border: 1px solid var(--ra-border-strong);
    background: var(--ra-surface-raised);
    font-family: var(--ra-font-mono);
    font-size: var(--ra-text-xs);
    color: var(--ra-fg);
  }
  .text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  [data-variant="rows"] .text { flex: 1; font-size: var(--ra-text-sm); }
  .x {
    display: inline-grid;
    place-items: center;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--ra-fg-subtle);
    cursor: pointer;
  }
  .x:hover { color: var(--ra-bad); background: var(--ra-surface-raised); }
  .x:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .problem { flex-basis: 100%; margin: 0; font-size: var(--ra-text-xs); color: var(--ra-bad); }
  .add { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .field {
    border: 1px solid var(--ra-border-strong);
    border-radius: var(--ra-radius);
    background: var(--ra-surface);
    color: var(--ra-fg);
    font: inherit;
    padding: 0 8px;
  }
  .field:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 1px; }
  .entry { min-width: 0; flex: 1 1 12rem; height: 28px; box-sizing: border-box; }
</style>
