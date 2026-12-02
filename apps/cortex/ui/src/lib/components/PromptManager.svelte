<script lang="ts">
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import {
    promptStore,
    PROMPT_TYPES,
    PROMPT_TYPE_LABEL,
    PROMPT_TYPE_TONE,
    type StoredPrompt,
    type PromptSaveInput,
    type PromptType,
  } from "$lib/stores/prompt-store.js";
  import { toast, toastCopied } from "$lib/stores/toast-store.js";
  import ConfirmModal from "$lib/components/ConfirmModal.svelte";
  import { formatRelativeTime } from "@reactive-agents/ui-core";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import { snapshotBadge } from "$lib/prompt-snapshot.js";
  import PromptEditorDrawer from "$lib/components/prompt-editor/PromptEditorDrawer.svelte";
  import { attachmentBrief, attachmentCount, attachmentSummary } from "$lib/prompt-attachments.js";
  import { tagsOf as parseTags } from "$lib/prompt-editor-state.js";
  import { loadQuickbarCatalog } from "$lib/chat-quickbar-data.js";
  import { PROMPT_SORTS, sortPrompts, usageHint, type PromptSort } from "$lib/prompt-usage.js";
  import PromptImportDrawer from "$lib/components/prompt-transfer/PromptImportDrawer.svelte";
  import {
    exportFileName,
    exportIds,
    exportPromptFile,
    importedToast,
    referencedVariableCount,
    saveTextFile,
    type AppliedView,
  } from "$lib/prompt-transfer.js";

  let prompts = $state<StoredPrompt[]>([]);
  let search = $state("");
  let typeFilter = $state<PromptType | "all">("all");

  /** The open editor drawer (its state lives in `PromptEditorDrawer`); `prompt: null` writes a new one. */
  let editor = $state<{ prompt: StoredPrompt | null; type: PromptType } | null>(null);

  let deleteTarget = $state<StoredPrompt | null>(null);

  const unsubscribe = promptStore.subscribe((p) => (prompts = p));
  /** Saved server id -> name, so a badge names the server instead of its id. */
  let serverNames = $state(new Map<string, string>());
  onMount(() => {
    void promptStore.load();
    void loadQuickbarCatalog().then((c) => {
      serverNames = new Map([...c.mcpServers, ...(c.disabledMcpServers ?? [])].map((s) => [s.serverId, s.name]));
    });
    return unsubscribe;
  });

  let sort = $state<PromptSort>("newest");

  const filtered = $derived(
    sortPrompts(prompts, sort)
      .filter((p) => (typeFilter === "all" ? true : p.type === typeFilter))
      .filter(
        (p) =>
          !search.trim() ||
          p.name.toLowerCase().includes(search.toLowerCase()) ||
          p.body.toLowerCase().includes(search.toLowerCase()),
      ),
  );

  const countsByType = $derived(
    PROMPT_TYPES.reduce<Record<PromptType, number>>(
      (acc, ty) => ({ ...acc, [ty]: prompts.filter((p) => p.type === ty).length }),
      { system: 0, persona: 0, task: 0, snippet: 0 },
    ),
  );

  const TYPE_LABEL = PROMPT_TYPE_LABEL;
  const TYPE_TONE = PROMPT_TYPE_TONE;

  const openCreate = (type: PromptType = "snippet") => (editor = { prompt: null, type });
  const openEdit = (p: StoredPrompt) => (editor = { prompt: p, type: p.type });

  /** Save for the drawer: it closes itself on `true` and stays open (with its own note) on `false`. */
  async function saveFromEditor(input: PromptSaveInput): Promise<boolean> {
    const id = editor?.prompt?.id ?? null;
    const ok = id == null ? await promptStore.save(input) : await promptStore.update(id, input);
    if (ok) toast.success(id == null ? "Prompt saved" : "Prompt updated");
    else toast.error("Save failed");
    return ok;
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    await promptStore.delete(deleteTarget.id);
    deleteTarget = null;
    toast.success("Prompt deleted");
  }

  /** Ids ticked for export; an Export press covers them, or every prompt when none is ticked. */
  let selected = $state(new Set<number>());
  let importOpen = $state(false);
  /** Bundle the global variables the exported prompts reference (default off; secrets are never included). */
  let includeVariables = $state(false);
  let variableCount = $state(0);
  $effect(() => {
    const ids = exportIds(selected, prompts);
    void referencedVariableCount(ids).then((n) => (variableCount = n));
  });
  const toggleSelected = (id: number) => {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    selected = next;
  };

  /** Download the prompt file for `ids` (one prompt: `single` names the file). */
  async function exportPrompts(ids: readonly number[], single?: string) {
    const r = await exportPromptFile(ids, undefined, { includeVariables });
    if (!r.ok) {
      toast.error("Export failed", r.error);
      return;
    }
    saveTextFile(exportFileName(single), r.value);
    toast.success(ids.length === 1 ? "Prompt exported" : `Exported ${ids.length} prompts`);
  }

  function importedFromDrawer(result: AppliedView) {
    importOpen = false;
    const t = importedToast(result.outcome);
    toast.success(t.title, t.message);
    void promptStore.load();
  }

  async function copyBody(p: StoredPrompt) {
    try {
      await navigator.clipboard.writeText(p.body);
      toastCopied("Prompt body copied to clipboard");
    } catch {
      toast.error("Copy failed");
    }
  }
</script>

<div class="pm">
  <div class="bar">
    <label class="sr-only" for="pm-search">Search prompts</label>
    <input id="pm-search" type="search" class="cx-control search" bind:value={search} placeholder="Search prompts" />
    <div class="filters" role="group" aria-label="Prompt type">
      <Chip on={typeFilter === "all"} onclick={() => (typeFilter = "all")}>All <span class="n">{prompts.length}</span></Chip>
      {#each PROMPT_TYPES as ty (ty)}
        <Chip on={typeFilter === ty} onclick={() => (typeFilter = typeFilter === ty ? "all" : ty)}>{TYPE_LABEL[ty]} <span class="n">{countsByType[ty]}</span></Chip>
      {/each}
    </div>
    <span class="grow"></span>
    <Select
      id="pm-sort"
      class="sort"
      aria-label="Sort prompts"
      value={sort}
      options={PROMPT_SORTS.map((s) => ({ value: s.value, label: s.label }))}
      onchange={(v) => (sort = PROMPT_SORTS.find((s) => s.value === v)?.value ?? sort)}
    />
    <Switch
      id="pm-include-variables"
      label="Include referenced variables"
      hint={`${variableCount} referenced. Secrets are never included.`}
      bind:checked={includeVariables}
    />
    <Button icon="file" onclick={() => (importOpen = true)} title="Import prompts from a file">Import</Button>
    <Button
      icon="download"
      disabled={prompts.length === 0}
      onclick={() => void exportPrompts(exportIds(selected, prompts))}
      title="Download a prompt file to share or back up"
    >{selected.size > 0 ? `Export ${selected.size} selected` : "Export all"}</Button>
    <Button variant="primary" icon="plus" onclick={() => openCreate(typeFilter === "all" ? "snippet" : typeFilter)}>New prompt</Button>
  </div>

  <div class="list">
    {#if filtered.length === 0}
      <EmptyState
        icon="book"
        title={prompts.length === 0 ? "No prompts yet" : "No prompts match"}
        description={prompts.length === 0 ? "Save system prompts, personas, tasks and snippets to reuse them in the Builder, chat and Beacon." : "Change the search or pick another type."}
      />
    {/if}
    <ul>
      {#each filtered as p (p.id)}
        <li class="item">
          <div class="item-h">
            <input type="checkbox" class="accent-accent-fill h-3.5 w-3.5" checked={selected.has(p.id)} onchange={() => toggleSelected(p.id)} aria-label={`Select ${p.name || "prompt"} for export`} />
            <Badge tone={TYPE_TONE[p.type]}>{TYPE_LABEL[p.type]}</Badge>
            <h3>{p.name || "Untitled"}</h3>
            {#each parseTags(p.tags) as tag (tag)}
              <Badge data>{tag}</Badge>
            {/each}
            {#if attachmentCount(p.attachments) > 0}
              <span class="brings" use:tooltip={attachmentSummary(p.attachments, (id) => serverNames.get(id) ?? id)}>
                <Badge data tone="io">{attachmentBrief(p.attachments, (id) => serverNames.get(id) ?? id)}</Badge>
              </span>
            {/if}
            {#if snapshotBadge(p.snapshot)}<Badge data tone="accent">{snapshotBadge(p.snapshot)}</Badge>{/if}
            <span class="grow"></span>
            <IconButton icon="copy" size="sm" label={`Copy ${p.name || "prompt"}`} onclick={() => void copyBody(p)} />
            <IconButton icon="download" size="sm" label={`Export ${p.name || "prompt"}`} onclick={() => void exportPrompts([p.id], p.name || "prompt")} />
            <IconButton icon="edit" size="sm" label={`Edit ${p.name || "prompt"}`} onclick={() => openEdit(p)} />
            <IconButton icon="trash" size="sm" label={`Delete ${p.name || "prompt"}`} onclick={() => (deleteTarget = p)} />
          </div>
          <p class="body">{p.body}</p>
          <p class="when" use:tooltip={new Date(p.updatedAt).toLocaleString()}>Updated {formatRelativeTime(new Date(p.updatedAt).getTime(), Date.now())} · {usageHint(p, Date.now())}</p>
        </li>
      {/each}
    </ul>
  </div>
</div>

{#if editor}
  {#key editor.prompt?.id ?? "new"}
    <PromptEditorDrawer
      prompt={editor.prompt}
      initialType={editor.type}
      serverLabel={(id) => serverNames.get(id) ?? id}
      onSave={saveFromEditor}
      onclose={() => (editor = null)}
    />
  {/key}
{/if}

{#if importOpen}
  <PromptImportDrawer onImported={importedFromDrawer} onclose={() => (importOpen = false)} />
{/if}

{#if deleteTarget}
  <ConfirmModal
    title="Delete prompt"
    message={`Delete "${deleteTarget.name || "Untitled"}"? This cannot be undone.`}
    confirmLabel="Delete"
    onConfirm={() => void confirmDelete()}
    onCancel={() => (deleteTarget = null)}
  />
{/if}

<style>
  .pm { height: 100%; min-height: 0; display: flex; flex-direction: column; gap: 12px; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; flex: none; }
  .search { width: 15rem; height: 32px; }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; }
  .n { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .grow { flex: 1; }
  .bar :global(.sort) { width: 8.5rem; }
  .list { flex: 1; min-height: 0; overflow-y: auto; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; max-width: 1280px; }
  /* minmax(0, 1fr): a grid item otherwise grows to its widest child, which let a long badge run past the card. */
  .item { padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel); background: var(--cortex-surface-1); display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; min-width: 0; }
  .brings { min-width: 0; max-width: 100%; display: inline-flex; }
  .brings :global(.cx-badge) { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .item-h { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
  h3 { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .body { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); white-space: pre-wrap; word-break: break-word; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; max-width: 96ch; }
  .when { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
