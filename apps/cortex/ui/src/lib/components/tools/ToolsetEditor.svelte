<script lang="ts">
  /**
   * Create or edit a custom toolset: a name and what it brings, picked with the same chip picker the
   * prompt editor uses (toolsets, built-in tools, MCP servers). Custom toolsets are hidden from the
   * picker: they do not nest. The server validates the name; its sentence is shown on save.
   * Mount per toolset (`{#key}`): the fields start from it once.
   */
  import { untrack } from "svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import PromptToolsField from "$lib/components/PromptToolsField.svelte";
  import type { PromptAttachments } from "$lib/prompt-attachments.js";
  import type { CustomToolset } from "$lib/custom-toolsets.js";

  interface Props {
    /** The toolset being edited; null creates a new one. */
    toolset: CustomToolset | null;
    saving: boolean;
    onSave: (body: { name: string; tools: string[]; mcpServerIds: string[] }) => void | Promise<void>;
    onCancel: () => void;
  }
  const { toolset, saving, onSave, onCancel }: Props = $props();

  let name = $state(untrack(() => toolset?.name ?? ""));
  let picks = $state<PromptAttachments>(untrack(() => ({ tools: [...(toolset?.tools ?? [])], mcpServerIds: [...(toolset?.mcpServerIds ?? [])] })));
  const canSave = $derived(name.trim() !== "" && (picks.tools.length > 0 || picks.mcpServerIds.length > 0));
</script>

<form
  class="te"
  aria-label={toolset ? `Edit ${toolset.name}` : "New toolset"}
  onsubmit={(e) => {
    e.preventDefault();
    if (canSave) void onSave({ name: name.trim(), tools: picks.tools, mcpServerIds: picks.mcpServerIds });
  }}
>
  <Field id="te-name" label="Name" hint="kebab-case, e.g. docs-reader. Built-in toolset names (research, web, file, read, code, git) are taken.">
    <Input id="te-name" bind:value={name} mono placeholder="docs-reader" describedBy="te-name-hint" />
  </Field>
  <PromptToolsField
    bind:value={picks}
    id="te-picks"
    label="What this toolset brings"
    hint="Pick it by name in a chat, the Builder or a saved prompt; agents get exactly these tools. Editing it updates everything that uses it."
    allowCustom={false}
  />
  <div class="te-actions">
    <Button type="submit" variant="primary" size="sm" disabled={!canSave || saving}>{saving ? "Saving…" : "Save toolset"}</Button>
    <Button size="sm" onclick={onCancel}>Cancel</Button>
  </div>
</form>

<style>
  .te { display: grid; gap: 14px; }
  .te-actions { display: flex; gap: 8px; }
</style>
