<script lang="ts">
  /**
   * Lab > Variables: global variables, defined once and used as `{{name}}` in every agent field, saved
   * prompt, run launch and gateway agent without declaring them per agent. A secret is used as
   * `{{secret.NAME}}`, stored sealed on the server and never shown again. Resolution order (one
   * server resolver): a value supplied at run time, the agent's own variable, a global, then a built-in.
   * Calls: `lib/variables-data.ts`.
   */
  import { onMount } from "svelte";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Panel from "$lib/components/kit/Panel.svelte";
  import ToolsShell from "$lib/components/tools/ToolsShell.svelte";
  import VariableEditor from "$lib/components/lab/VariableEditor.svelte";
  import VariablesImportDrawer from "$lib/components/variables/VariablesImportDrawer.svelte";
  import { exportVariablesFile, variablesFileName, type VariablesApplied } from "$lib/variables-file.js";
  import { saveTextFile } from "$lib/prompt-transfer.js";
  import {
    createVariable,
    deleteVariable,
    deleteWarning,
    fetchBuiltins,
    fetchVariables,
    patchVariable,
    tokenOf,
    type BuiltinVariable,
    type GlobalVariable,
    type VariableBody,
  } from "$lib/variables-data.js";

  interface Props {
    /** Called with the count after each load, for the tab label. */
    onCount?: (n: number) => void;
  }
  const { onCount }: Props = $props();

  const ctx = { base: CORTEX_SERVER_URL };
  let variables = $state<GlobalVariable[]>([]);
  let builtins = $state<BuiltinVariable[]>([]);
  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let selectedId = $state<number | null>(null);
  let mode = $state<"view" | "new" | "edit">("view");
  let saving = $state(false);
  const selected = $derived(variables.find((v) => v.id === selectedId) ?? (mode === "new" ? null : (variables[0] ?? null)));

  async function load() {
    const [vs, bs] = await Promise.all([fetchVariables(ctx), fetchBuiltins(ctx)]);
    loading = false;
    if (!vs.ok) {
      loadError = vs.error;
      return;
    }
    loadError = null;
    variables = vs.value;
    onCount?.(vs.value.length);
    if (bs.ok) builtins = bs.value;
  }
  onMount(() => void load());

  async function save(body: VariableBody) {
    saving = true;
    const creating = mode === "new";
    const r = creating ? await createVariable(ctx, body) : selected ? await patchVariable(ctx, selected.id, body) : ({ ok: false, error: "Pick a variable first." } as const);
    saving = false;
    if (!r.ok) return void toast.error(creating ? "Create failed" : "Save failed", r.error);
    toast.success(creating ? "Variable created" : "Variable saved");
    mode = "view";
    await load();
    if (creating && typeof r.value === "number" && r.value > 0) selectedId = r.value;
  }

  async function remove(v: GlobalVariable) {
    const ok = await confirmAction({ title: "Delete variable?", message: deleteWarning(v), confirmLabel: "Delete" });
    if (!ok) return;
    const r = await deleteVariable(ctx, v.id);
    if (!r.ok) return void toast.error("Delete failed", r.error);
    toast.success("Deleted");
    selectedId = null;
    mode = "view";
    await load();
  }

  let importOpen = $state(false);

  async function exportList() {
    const r = await exportVariablesFile();
    if (!r.ok) return void toast.error("Export failed", r.error);
    saveTextFile(variablesFileName(), r.value);
    toast.success("Variables exported", "Secrets are listed by name only; set their values on the target.");
  }

  function imported(r: VariablesApplied) {
    importOpen = false;
    toast.success(r.created + r.overwritten === 0 ? "Nothing imported" : "Variables imported", `${r.created} created, ${r.overwritten} replaced`);
    void load();
  }

  const usageText =(v: GlobalVariable): string => `Used in ${v.usage.agents} agent${v.usage.agents === 1 ? "" : "s"} and ${v.usage.prompts} prompt${v.usage.prompts === 1 ? "" : "s"}`;
</script>

<ToolsShell listLabel="Variables">
  {#snippet bar()}
    <Button variant="primary" size="field" icon="plus" onclick={() => { mode = "new"; selectedId = null; }}>New variable</Button>
    <Button size="field" icon="file" onclick={() => (importOpen = true)} title="Import variables from a file">Import</Button>
    <Button size="field" icon="download" disabled={variables.length === 0} onclick={() => void exportList()} title="Download every variable as a file; secrets are names only, never a value">Export</Button>
  {/snippet}
  {#snippet meta()}
    {#if !loading}<span>{variables.length} variable{variables.length === 1 ? "" : "s"}</span>{/if}
  {/snippet}
  {#snippet list()}
    {#if loading}
      <div class="tsh-skel" role="status" aria-label="Loading variables">
        {#each [0, 1, 2] as i (i)}<div class="chat-skeleton" style:animation-delay="{i * 120}ms"></div>{/each}
      </div>
    {:else if loadError}
      <p class="tsh-note" role="alert">{loadError}</p>
    {:else if variables.length === 0}
      <p class="tsh-note">No variables yet.</p>
    {:else}
      <ul class="vt-list">
        {#each variables as v (v.id)}
          <li>
            <button type="button" class="tsh-row" aria-current={selected?.id === v.id ? "true" : undefined} onclick={() => { selectedId = v.id; mode = "view"; }}>
              <span class="vt-name">{tokenOf(v)}</span>
              <span class="vt-meta">
                <Badge data>{v.secret ? "secret" : v.type}</Badge>
                {#if v.secret}<Badge tone={v.set ? "ok" : "warn"}>{v.set ? "set" : "not set"}</Badge>{/if}
                <span class="vt-use">{v.usage.agents} agents · {v.usage.prompts} prompts</span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {/snippet}
  {#snippet detail()}
    {#if mode === "new"}
      <Panel title="New variable">
        <VariableEditor variable={null} {saving} onSave={save} onCancel={() => (mode = "view")} />
      </Panel>
    {:else if selected && mode === "edit"}
      {#key selected.id}
        <Panel title={`Edit ${selected.name}`}>
          <VariableEditor variable={selected} {saving} onSave={save} onCancel={() => (mode = "view")} />
        </Panel>
      {/key}
    {:else if selected}
      <Panel title={tokenOf(selected)}>
        {#snippet actions()}
          <Button size="sm" icon="edit" onclick={() => (mode = "edit")}>Edit</Button>
          <Button size="sm" variant="danger" icon="trash" onclick={() => remove(selected)}>Delete</Button>
        {/snippet}
        <dl class="vt-facts">
          <dt>Scope</dt><dd>{selected.scope}</dd>
          <dt>Type</dt><dd>{selected.secret ? "secret" : selected.type}</dd>
          <dt>Value</dt>
          <dd>{#if selected.secret}{selected.set ? "Set (hidden)" : "Not set"}{:else}<code class="vt-val">{selected.value ?? ""}</code>{/if}</dd>
          {#if selected.description}<dt>About</dt><dd>{selected.description}</dd>{/if}
          <dt>Usage</dt><dd>{usageText(selected)}</dd>
        </dl>
        {#if selected.secret}
          <p class="vt-hint">Secrets resolve inside MCP server settings (env, headers, args, URL) when an agent is built. They never appear in prompts, run history or exports.</p>
        {/if}
      </Panel>
    {:else if !loading}
      <EmptyState icon="code" title="Define a value once" description="A variable is available as {'{{name}}'} in every agent field, saved prompt and run, without declaring it per agent. A value supplied at run time and an agent's own variable win over it." />
    {/if}
    {#if mode === "view" && builtins.length > 0}
      <Panel title="Built-in variables">
        <div class="vt-chips" role="group" aria-label="Built-in variables">
          {#each builtins as b (b.name)}<Chip data>{`{{${b.name}}}`}{b.value ? ` = ${b.value}` : ""}</Chip>{/each}
        </div>
        <p class="vt-hint">Always available, lowest precedence. {'{{workspace}}'} and {'{{agentName}}'} come from the run.</p>
      </Panel>
    {/if}
  {/snippet}
</ToolsShell>

{#if importOpen}
  <VariablesImportDrawer onImported={imported} onclose={() => (importOpen = false)} />
{/if}

<style>
  .vt-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .vt-name { font-family: var(--cortex-font-data); font-size: var(--cortex-t-sm); color: var(--cortex-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vt-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .vt-use { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .vt-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 0 0 10px; font-size: var(--cortex-t-sm); }
  .vt-facts dt { color: var(--cortex-text-3); }
  .vt-facts dd { margin: 0; color: var(--cortex-text); overflow-wrap: anywhere; }
  .vt-val { font-family: var(--cortex-font-data); }
  .vt-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  .vt-hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
</style>
