<script lang="ts">
  /**
   * Lab > Tools > Toolsets: the user's named tool selections. A list, an editor (create and edit) and
   * delete. A toolset is picked by name in the chat /tools menu, the Builder Tools section and a
   * saved prompt's tools; the server expands it to its tools when a run is built. Calls:
   * `lib/tools-page-data.ts`; pickers and expansion: `lib/custom-toolsets.ts`.
   */
  import { toast } from "$lib/stores/toast-store.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import ToolsShell from "$lib/components/tools/ToolsShell.svelte";
  import ToolsetEditor from "$lib/components/tools/ToolsetEditor.svelte";
  import { createToolset, deleteToolset, patchToolset, type ApiCtx } from "$lib/tools-page-data.js";
  import { toolsetServerName, type CustomToolset } from "$lib/custom-toolsets.js";

  interface Props {
    ctx: ApiCtx;
    toolsets: readonly CustomToolset[];
    /** Saved MCP servers, to show a toolset's server by name. */
    servers: readonly { readonly serverId: string; readonly name: string }[];
    loading: boolean;
    onChanged: () => void | Promise<void>;
  }
  const { ctx, toolsets, servers, loading, onChanged }: Props = $props();

  let selectedId = $state<number | null>(null);
  /** `new` = the editor creates; `edit` = it edits the selected toolset. */
  let mode = $state<"view" | "new" | "edit">("view");
  let saving = $state(false);
  const selected = $derived(toolsets.find((t) => t.id === selectedId) ?? (mode === "new" ? null : (toolsets[0] ?? null)));

  async function save(body: { name: string; tools: string[]; mcpServerIds: string[] }) {
    saving = true;
    const creating = mode === "new";
    const r = creating ? await createToolset(ctx, body) : selected ? await patchToolset(ctx, selected.id, body) : ({ ok: false, error: "Pick a toolset first." } as const);
    saving = false;
    if (!r.ok) return void toast.error(creating ? "Create failed" : "Save failed", r.error);
    toast.success(creating ? "Toolset created" : "Toolset saved", r.value.warnings.join(" ") || undefined);
    mode = "view";
    await onChanged();
    if (creating && r.value.id > 0) selectedId = r.value.id;
  }

  async function remove(t: CustomToolset) {
    const ok = await confirmAction({ title: "Delete toolset?", message: `"${t.name}" is removed. A chat, saved prompt or agent that still picks it by name gets no tools from it.`, confirmLabel: "Delete" });
    if (!ok) return;
    const r = await deleteToolset(ctx, t.id);
    if (!r.ok) return void toast.error("Delete failed", r.error);
    toast.success("Deleted");
    selectedId = null;
    mode = "view";
    await onChanged();
  }
</script>

<ToolsShell listLabel="Toolsets">
  {#snippet bar()}
    <Button variant="primary" size="field" icon="plus" onclick={() => { mode = "new"; selectedId = null; }}>New toolset</Button>
  {/snippet}
  {#snippet meta()}
    {#if !loading}<span>{toolsets.length} toolset{toolsets.length === 1 ? "" : "s"}</span>{/if}
  {/snippet}
  {#snippet list()}
    {#if loading}
      <div class="tsh-skel" role="status" aria-label="Loading toolsets">
        {#each [0, 1, 2] as i (i)}<div class="chat-skeleton" style:animation-delay="{i * 120}ms"></div>{/each}
      </div>
    {:else if toolsets.length === 0}
      <p class="tsh-note">No toolsets yet.</p>
    {:else}
      <ul class="ts-list">
        {#each toolsets as t (t.id)}
          <li>
            <button type="button" class="tsh-row" aria-current={selected?.id === t.id ? "true" : undefined} onclick={() => { selectedId = t.id; mode = "view"; }}>
              <span class="ts-name">{t.name}</span>
              <span class="ts-desc">{[...t.tools, ...t.mcpServerIds.map((s) => `server ${toolsetServerName(s, servers)}`)].join(", ")}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {/snippet}
  {#snippet detail()}
    {#if mode === "new"}
      <Panel title="New toolset">
        <ToolsetEditor toolset={null} {saving} onSave={save} onCancel={() => (mode = "view")} />
      </Panel>
    {:else if selected && mode === "edit"}
      {#key selected.id}
        <Panel title={`Edit ${selected.name}`}>
          <ToolsetEditor toolset={selected} {saving} onSave={save} onCancel={() => (mode = "view")} />
        </Panel>
      {/key}
    {:else if selected}
      <Panel title={selected.name}>
        {#snippet actions()}
          <Button size="sm" icon="edit" onclick={() => (mode = "edit")}>Edit</Button>
          <Button size="sm" variant="danger" icon="trash" onclick={() => remove(selected)}>Delete</Button>
        {/snippet}
        <div class="ts-chips" role="group" aria-label="Tools in this toolset">
          {#each selected.tools as tool (tool)}<Chip data>{tool}</Chip>{/each}
          {#each selected.mcpServerIds as sid (sid)}<Chip data icon="server">{toolsetServerName(sid, servers)}</Chip>{/each}
          {#if selected.tools.length === 0 && selected.mcpServerIds.length === 0}<p class="tsh-note">Empty.</p>{/if}
        </div>
        <p class="ts-hint">Pick it by name in the chat /tools menu, the Builder Tools section or a saved prompt. Agents get exactly these tools.</p>
      </Panel>
    {:else if !loading}
      <EmptyState icon="tool" title="Name a set of tools" description="A toolset bundles tools, built-in toolsets and MCP servers under one name. Pick it in a chat, the Builder or a saved prompt, and change it in one place." />
    {/if}
  {/snippet}
</ToolsShell>

<style>
  .ts-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .ts-name { font-family: var(--cortex-font-data); font-size: var(--cortex-t-sm); color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ts-desc { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ts-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  .ts-hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
