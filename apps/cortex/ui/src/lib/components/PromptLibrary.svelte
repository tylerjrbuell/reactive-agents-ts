<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { inlineOverride, inlineSaveInput, isEditKey, savedAfterEdit, type InlineDraft } from "$lib/prompt-inline-edit.js";
  import PromptInlineEdit from "$lib/components/PromptInlineEdit.svelte";
  import {
    promptStore,
    PROMPT_TYPES,
    PROMPT_TYPE_LABEL,
    PROMPT_TYPE_TONE,
    type StoredPrompt,
    type PromptType,
  } from "$lib/stores/prompt-store.js";
  import { emptyPromptsText, pickerPrompts } from "$lib/prompt-picker.js";
  import { attachmentCount, attachmentSummary } from "$lib/prompt-attachments.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import { snapshotBadge } from "$lib/prompt-snapshot.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Select from "$lib/components/kit/Select.svelte";

  interface Props {
    /** Pick: the body to use (edited text for an inline "Use once") and the prompt it belongs to. */
    onSelect: (body: string, prompt: StoredPrompt) => void;
    /** Open this prompt's inline editor on mount (`/prompt edit …`). */
    editPrompt?: StoredPrompt | null;
    /** Whether the inline editor holds unsaved edits, so the popup can ask before closing. */
    ondirty?: (dirty: boolean) => void;
    /** Prompt types listed first (the field's own kinds). Others stay listed after them. */
    types?: PromptType[];
    /** Pre-selected type for the save form (e.g. "system" next to a system-prompt field). */
    defaultSaveType?: PromptType;
  }
  let { onSelect, editPrompt = null, ondirty, types = [], defaultSaveType = "snippet" }: Props = $props();

  let prompts = $state<StoredPrompt[]>([]);
  /** The row open in the inline editor (id), if any. */
  let editingId = $state<number | null>(untrack(() => editPrompt?.id ?? null));
  let search = $state("");
  let typeFilter = $state<PromptType | "all">("all");
  let saving = $state(false);
  let saveName = $state("");
  let saveBody = $state("");
  // Initial value only: the form keeps the user's pick after it opens.
  let saveType = $state<PromptType>(untrack(() => defaultSaveType));
  let showSaveForm = $state(false);

  async function deletePrompt(p: StoredPrompt): Promise<void> {
    const ok = await confirmAction({
      title: `Delete ${p.name || "this prompt"}?`,
      message: "The saved prompt is deleted. This cannot be undone.",
      confirmLabel: "Delete prompt",
    });
    if (ok) await promptStore.delete(p.id);
  }

  const unsubscribe = promptStore.subscribe((p) => (prompts = p));
  onMount(() => {
    void promptStore.load();
    // Type-to-search from the first key; `/prompt edit` opens the editor, which takes focus itself.
    // (After a tick: the popup's portal moves the panel into <body> once its own effects have run.)
    if (editingId === null) void tick().then(() => document.getElementById("pl-search")?.focus());
    return unsubscribe;
  });

  // `types` only puts the field's own kinds first; every saved prompt stays listed (lib/prompt-picker.ts).
  const visibleTypes = [...PROMPT_TYPES];
  const filtered = $derived(pickerPrompts(prompts, { preferred: types, typeFilter, search }));
  const emptyText = $derived(emptyPromptsText(prompts.length, filtered.length));



  /** Scroll the editor into the popup's own scroll area (a row far down the list opens off screen). */
  function reveal(node: HTMLElement) {
    void tick().then(() => node.scrollIntoView({ block: "nearest" }));
  }

  /** Back to the list, focus on the row's edit button. */
  function closeEditor(id: number) {
    editingId = null;
    ondirty?.(false);
    void tick().then(() => document.getElementById(`pl-edit-${id}`)?.focus());
  }

  async function saveAndUse(p: StoredPrompt, d: InlineDraft): Promise<boolean> {
    const ok = await promptStore.update(p.id, inlineSaveInput(p, d));
    if (ok) {
      editingId = null;
      ondirty?.(false);
      onSelect(d.body.trim(), savedAfterEdit(p, d));
    }
    return ok;
  }

  function useOnce(p: StoredPrompt, d: InlineDraft) {
    editingId = null;
    ondirty?.(false);
    onSelect(inlineOverride(d).body, p);
  }

  function onRowKey(e: KeyboardEvent, p: StoredPrompt) {
    if (!isEditKey(e)) return;
    e.preventDefault();
    editingId = p.id;
  }

  async function save() {
    if (!saveBody.trim()) return;
    saving = true;
    await promptStore.save({ name: saveName || "Untitled", body: saveBody.trim(), type: saveType });
    saving = false;
    showSaveForm = false;
    saveName = "";
    saveBody = "";
  }
</script>

<div class="pl">
  <label class="sr-only" for="pl-search">Search prompts</label>
  <input id="pl-search" type="search" class="cx-control" bind:value={search} placeholder="Search prompts" />
  {#if visibleTypes.length > 1}
    <div class="filters" role="group" aria-label="Prompt type">
      <Chip on={typeFilter === "all"} onclick={() => (typeFilter = "all")}>All</Chip>
      {#each visibleTypes as ty (ty)}
        <Chip on={typeFilter === ty} onclick={() => (typeFilter = typeFilter === ty ? "all" : ty)}>{PROMPT_TYPE_LABEL[ty]}</Chip>
      {/each}
    </div>
  {/if}
  <ul class="list" class:editing={editingId !== null}>
    {#each filtered as p (p.id)}
      {#if p.id === editingId}
        <li class="editing-row" use:reveal>
          <PromptInlineEdit prompt={p} onUseOnce={(d) => useOnce(p, d)} onSave={(d) => saveAndUse(p, d)} onCancel={() => closeEditor(p.id)} {ondirty} />
        </li>
      {:else}
      <li>
        <button type="button" class="pick" onclick={() => onSelect(p.body, p)} onkeydown={(e) => onRowKey(e, p)}>
          <span class="pick-h">
            <Badge tone={PROMPT_TYPE_TONE[p.type]}>{PROMPT_TYPE_LABEL[p.type]}</Badge>
            {#if p.name}<span class="name">{p.name}</span>{/if}
            {#if snapshotBadge(p.snapshot)}<Badge data tone="accent">{snapshotBadge(p.snapshot)}</Badge>{/if}
            {#if attachmentCount(p.attachments) > 0}<span class="tools" use:tooltip={attachmentSummary(p.attachments)}><Icon name="tool" size="sm" />{attachmentCount(p.attachments)}</span>{/if}
          </span>
          <span class="snip">{p.body.slice(0, 80)}{p.body.length > 80 ? "…" : ""}</span>
        </button>
        <IconButton id="pl-edit-{p.id}" icon="edit" size="sm" label={`Edit ${p.name || "prompt"}`} tip="Edit (E)" onclick={() => (editingId = p.id)} />
        <IconButton icon="trash" size="sm" label={`Delete ${p.name || "prompt"}`} onclick={() => void deletePrompt(p)} />
      </li>
      {/if}
    {/each}
    {#if emptyText}
      <li class="none">{emptyText}</li>
    {/if}
  </ul>
  {#if showSaveForm}
    <div class="save">
      <div class="save-row">
        <input class="cx-control" aria-label="Prompt name" bind:value={saveName} placeholder="Name (optional)" />
        <Select
          id="pl-type"
          class="type"
          aria-label="Prompt type"
          value={saveType}
          options={PROMPT_TYPES.map((ty) => ({ value: ty, label: PROMPT_TYPE_LABEL[ty] }))}
          onchange={(v) => (saveType = PROMPT_TYPES.find((ty) => ty === v) ?? saveType)}
        />
      </div>
      <textarea class="cx-control" aria-label="Prompt text" bind:value={saveBody} placeholder="The prompt text" rows={3}></textarea>
      <div class="save-row">
        <Button size="sm" variant="ghost" onclick={() => { showSaveForm = false; }}>Cancel</Button>
        <Button size="sm" variant="primary" disabled={saving || !saveBody.trim()} onclick={() => void save()}>{saving ? "Saving…" : "Save prompt"}</Button>
      </div>
    </div>
  {:else}
    <Button size="sm" icon="plus" onclick={() => { showSaveForm = true; saveType = defaultSaveType; }}>Save a prompt</Button>
  {/if}
</div>

<style>
  .pl { display: flex; flex-direction: column; gap: 8px; padding: 8px; min-width: 300px; }
  .pl :global(.cx-control) { height: 30px; }
  .pl textarea:global(.cx-control) { height: auto; }
  .filters { display: flex; flex-wrap: wrap; gap: 4px; }
  .list { list-style: none; margin: 0; padding: 0; max-height: 13rem; overflow-y: auto; display: grid; gap: 2px; }
  .list.editing { max-height: none; overflow-y: visible; }
  .list li { display: flex; align-items: flex-start; gap: 2px; }
  .list li.editing-row { display: block; padding: 6px 8px; border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); }
  .pick {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 2px;
    padding: 6px 8px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    text-align: left;
    cursor: pointer;
    font-family: var(--cortex-font-ui);
  }
  .pick:hover { background: var(--cortex-surface-2); }
  .pick:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: -2px; }
  .pick-h { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .name { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tools { display: inline-flex; align-items: center; gap: 3px; flex: none; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .snip { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .none { padding: 8px; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); justify-content: center; }
  .save { display: grid; gap: 6px; padding-top: 8px; border-top: 1px solid var(--cortex-line); }
  .save-row { display: flex; gap: 6px; justify-content: flex-end; }
  .save-row :global(.cx-control) { flex: 1; min-width: 0; }
  .save-row :global(.type) { flex: none; width: 7.5rem; }
</style>
