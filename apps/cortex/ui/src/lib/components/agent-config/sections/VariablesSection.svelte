<script lang="ts">
  import ConfigSection from "../ConfigSection.svelte";
  import FieldEditor from "../FieldEditor.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import { VARIABLE_FIELD_TYPES } from "$lib/field-editor.js";
  import { lookupKnownValues } from "$lib/variables-data.js";
  import type { VariableDef } from "$lib/types/agent-config.js";
  import type { PanelAgentConfig } from "../types.js";

  interface Props {
    config: PanelAgentConfig;
    open: boolean;
    onToggle: () => void;
  }
  let { config = $bindable(), open, onToggle }: Props = $props();

  // Names come from the `{{tokens}}` in the config (AgentConfigPanel keeps them in sync), so the
  // editor locks them; the rest (type, default, description, required) is edited like any field.
  function setVariables(variables: VariableDef[]) {
    config = { ...config, variables };
  }

  // Tokens a global variable or built-in already satisfies, asked of the one server resolver
  // (the preview is its answer; there is no client twin). Refreshed when the set of names changes.
  const names = $derived((config.variables ?? []).map((v) => v.name));
  const namesKey = $derived(names.join("\u0000"));
  let known = $state<Record<string, string>>({});
  $effect(() => {
    const key = namesKey;
    const list = key === "" ? [] : key.split("\u0000");
    let stale = false;
    void lookupKnownValues(list).then((k) => {
      if (!stale) known = k;
    });
    return () => (stale = true);
  });
  /** Defined here wins over a global: a variable with a default is not "using global". */
  const usingGlobal = $derived((config.variables ?? []).filter((v) => v.default === undefined && Object.hasOwn(known, v.name)));
</script>

<ConfigSection id="variables" icon="code" title="Variables" {open} {onToggle}>
  {#snippet head()}
      <span>{(config.variables ?? []).length} detected</span>
  {/snippet}
  <p class="acp-hint leading-relaxed">
    Use <code>{'{{name}}'}</code> in any field — variables are detected automatically. Values are filled per run. A name that
    matches a global variable (Lab &gt; Variables) or a built-in such as <code>{'{{date}}'}</code> needs no definition here.
  </p>
  {#if usingGlobal.length > 0}
    <div class="vs-global" role="group" aria-label="Variables satisfied globally">
      {#each usingGlobal as v (v.name)}<Chip data>{`{{${v.name}}}`} using global: {known[v.name]}</Chip>{/each}
    </div>
  {/if}
  {#if (config.variables ?? []).length === 0}
    <p class="acp-hint">No variables yet. Add a <code>{'{{name}}'}</code> token to any field above and it appears here automatically.</p>
  {:else}
    <FieldEditor fields={config.variables ?? []} types={VARIABLE_FIELD_TYPES} onChange={setVariables} lockNames showDefault idPrefix="var" />
  {/if}
</ConfigSection>

<style>
  .vs-global { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
</style>
