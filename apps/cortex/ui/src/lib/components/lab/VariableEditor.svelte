<script lang="ts">
  /**
   * Create or edit a global variable. A secret's value input is a password field that is never
   * prefilled: the server does not send it, and leaving it blank on an edit keeps the stored one.
   * The secret flag is fixed once created (the server refuses to flip it). Mount per variable
   * (`{#key}`): the fields start from it once.
   */
  import { untrack } from "svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Switch from "$lib/components/kit/Switch.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import type { GlobalVariable, GlobalVariableType, VariableBody } from "$lib/variables-data.js";

  interface Props {
    /** The variable being edited; null creates a new one. */
    variable: GlobalVariable | null;
    saving: boolean;
    onSave: (body: VariableBody) => void | Promise<void>;
    onCancel: () => void;
  }
  const { variable, saving, onSave, onCancel }: Props = $props();

  const TYPE_OPTIONS = [
    { value: "string", label: "Text" },
    { value: "multiline", label: "Long text" },
    { value: "number", label: "Number" },
    { value: "enum", label: "One of a list" },
  ] as const;

  let name = $state(untrack(() => variable?.name ?? ""));
  let secret = $state(untrack(() => variable?.secret ?? false));
  let type = $state<string>(untrack(() => variable?.type ?? "string"));
  // A secret's value starts empty, always.
  let value = $state(untrack(() => (variable?.secret ? "" : (variable?.value ?? ""))));
  let description = $state(untrack(() => variable?.description ?? ""));
  let options = $state(untrack(() => (variable?.enumValues ?? []).join(", ")));

  const editing = $derived(variable !== null);
  const enumValues = $derived(options.split(",").map((s) => s.trim()).filter((s) => s !== ""));
  const effectiveType = $derived<GlobalVariableType>(secret && type !== "multiline" ? "string" : (type as GlobalVariableType));
  /** A secret edit may leave the value blank (keep it); everything else needs one. */
  const needsValue = $derived(!(secret && editing));
  const canSave = $derived(name.trim() !== "" && (!needsValue || value !== "") && (effectiveType !== "enum" || enumValues.length > 0));

  function submit() {
    if (!canSave) return;
    const body: VariableBody = {
      name: name.trim(),
      type: effectiveType,
      description: description.trim(),
      ...(effectiveType === "enum" ? { enumValues } : {}),
      ...(value !== "" ? { value } : {}),
      ...(editing ? {} : { secret }),
    };
    void onSave(body);
  }
</script>

<form class="ve" aria-label={variable ? `Edit ${variable.name}` : "New variable"} onsubmit={(e) => { e.preventDefault(); submit(); }}>
  <Field id="ve-name" label="Name" hint={secret ? `Used as {{secret.${name || "NAME"}}}. Letters, numbers and underscores.` : `Used as {{${name || "name"}}}. Letters, numbers and underscores.`}>
    <Input id="ve-name" bind:value={name} mono placeholder="company" describedBy="ve-name-hint" />
  </Field>
  <Switch
    id="ve-secret"
    label="Secret"
    bind:checked={secret}
    disabled={editing}
    hint={editing ? "Fixed once created. Delete and create again to change it." : "Stored sealed on this machine. Never shown again, exported or written to run history. Usable in MCP server settings only."}
  />
  {#if !secret}
    <Field id="ve-type" label="Type">
      <Select id="ve-type" bind:value={type} options={TYPE_OPTIONS} describedBy="ve-type-hint" />
    </Field>
  {/if}
  {#if effectiveType === "enum" && !secret}
    <Field id="ve-options" label="Options" hint="Comma separated.">
      <Input id="ve-options" bind:value={options} mono placeholder="formal, casual, playful" describedBy="ve-options-hint" />
    </Field>
  {/if}
  <Field
    id="ve-value"
    label={secret && editing ? "New value" : "Value"}
    hint={secret && editing ? (variable?.set ? "A value is set. Leave blank to keep it." : "No value is stored yet.") : undefined}
  >
    {#if secret}
      <Input id="ve-value" type="password" autocomplete="off" bind:value placeholder={editing ? "Set. Type to replace" : ""} />
    {:else if effectiveType === "multiline"}
      <Textarea id="ve-value" bind:value rows={5} />
    {:else if effectiveType === "enum"}
      <Select id="ve-value" bind:value options={enumValues.map((o) => ({ value: o, label: o }))} placeholder="Pick an option" />
    {:else}
      <Input id="ve-value" bind:value type={effectiveType === "number" ? "number" : "text"} mono={effectiveType === "number"} />
    {/if}
  </Field>
  <Field id="ve-desc" label="Description" hint="Optional. Shown in the list.">
    <Input id="ve-desc" bind:value={description} describedBy="ve-desc-hint" />
  </Field>
  <div class="ve-actions">
    <Button type="submit" variant="primary" size="sm" disabled={!canSave || saving}>{saving ? "Saving…" : "Save variable"}</Button>
    <Button size="sm" onclick={onCancel}>Cancel</Button>
  </div>
</form>

<style>
  .ve { display: grid; gap: 14px; }
  .ve-actions { display: flex; gap: 8px; }
</style>
