<script lang="ts">
  /**
   * Fill a saved agent's run variables before it runs (Lab Builder Run, Saved
   * agents Trigger). Kit `Overlay` modal: one field per variable, a live
   * preview of the resolved prompt, then Run.
   */
  import type { VariableDef } from "../types/agent-config.js";
  import { CORTEX_SERVER_URL } from "../constants.js";
  import Overlay from "./kit/Overlay.svelte";
  import Field from "./kit/Field.svelte";
  import Input from "./kit/Input.svelte";
  import Select from "./kit/Select.svelte";
  import Textarea from "./kit/Textarea.svelte";
  import Button from "./kit/Button.svelte";
  import Chip from "./kit/Chip.svelte";
  import { untrack } from "svelte";
  import { lookupKnownValues } from "../variables-data.js";
  import {
    askableVariables,
    initialValues,
    paramSeedKey,
    paramValue,
    validateParamValues,
    toVariableValues,
    type ParamValues,
    type ParamErrors,
  } from "./param-fill-validate.js";

  interface Props {
    open: boolean;
    variables: VariableDef[];
    /** The unresolved config payload (e.g. { prompt, systemPrompt, taskContext }) for preview. */
    previewPayload: Record<string, unknown>;
    onConfirm: (values: Record<string, string | number>) => void;
    onCancel: () => void;
  }
  let { open, variables, previewPayload, onConfirm, onCancel }: Props = $props();

  // Seeded by the $effect below (which also re-seeds when the name set changes),
  // so the initializer is intentionally empty to avoid capturing a stale snapshot.
  let values: ParamValues = $state({});
  let errors: ParamErrors = $state({});
  let preview = $state<string>("");
  let previewUnresolved = $state<string[]>([]);
  let previewTimer: ReturnType<typeof setTimeout> | undefined;

  // Re-seed only when the variable *name set* changes or the modal (re)opens
  // (`paramSeedKey`), NOT on every `variables` array-reference change: a parent
  // that passes a fresh array each render would otherwise wipe the user's input.
  // `lastSeedKey` is a plain (non-reactive) let so the effect cannot retrigger itself.
  let lastSeedKey = "";
  $effect(() => {
    const seedKey = paramSeedKey(open, variables);
    if (seedKey !== lastSeedKey) {
      lastSeedKey = seedKey;
      if (open) {
        values = initialValues(variables);
        errors = {};
      }
    }
  });

  // Names a global variable or built-in already satisfies are not asked (the server resolver fills
  // them at launch); `known` is its answer for this dialog's variables. Keyed like the seeding above
  // so a fresh `variables` array with the same names does not refetch.
  let known = $state<Record<string, string>>({});
  let knownLoaded = $state(false);
  $effect(() => {
    const key = paramSeedKey(open, variables);
    if (key === "" && !open) {
      known = {};
      knownLoaded = false;
      return;
    }
    let stale = false;
    void lookupKnownValues(untrack(() => variables).map((v) => v.name)).then((k) => {
      if (stale) return;
      known = k;
      knownLoaded = true;
    });
    return () => (stale = true);
  });
  const asked = $derived(askableVariables(variables, known));
  const fromGlobal = $derived(variables.filter((v) => !asked.includes(v)));
  // Every variable satisfied globally: nothing to ask, run straight away (once per open).
  let autoRan = false;
  $effect(() => {
    if (!open) {
      autoRan = false;
      return;
    }
    if (knownLoaded && asked.length === 0 && !autoRan) {
      autoRan = true;
      onConfirm({});
    }
  });

  // Cancel any pending debounced preview when the modal is destroyed so a
  // late fetch cannot fire after close. Reads nothing reactive → runs once.
  $effect(() => () => {
    if (previewTimer) clearTimeout(previewTimer);
  });

  function schedulePreview() {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 250);
  }

  async function refreshPreview() {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/template/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          payload: previewPayload,
          variables,
          values: toVariableValues(variables, values),
        }),
      });
      if (!res.ok) {
        // Clear so a failed refresh never leaves a stale preview on screen.
        preview = "";
        previewUnresolved = [];
        return;
      }
      const json = (await res.json()) as { resolved: Record<string, unknown>; unresolved: string[] };
      preview = typeof json.resolved.prompt === "string" ? json.resolved.prompt : JSON.stringify(json.resolved, null, 2);
      previewUnresolved = json.unresolved;
    } catch {
      // Best-effort preview: drop any stale result on network failure.
      preview = "";
      previewUnresolved = [];
    }
  }

  function submit() {
    errors = validateParamValues(asked, values);
    if (Object.keys(errors).length > 0) return;
    onConfirm(toVariableValues(asked, values));
  }

  // The fields render before the seeding effect runs, so a value can be unset
  // for one tick: read it as "" (the kit inputs reject an undefined bound value).
  const valueOf = (v: VariableDef): string => paramValue(values, v.name);
  const setValue = (v: VariableDef, x: string | undefined) => {
    values[v.name] = x ?? "";
  };
  const fieldId = (i: number) => `param-fill-${i}`;
  const labelOf = (v: VariableDef) => (v.required === false ? `${v.name} (optional)` : v.name);
  const describedBy = (i: number, v: VariableDef) =>
    errors[v.name] ? `${fieldId(i)}-error` : v.description ? `${fieldId(i)}-hint` : undefined;
</script>

<Overlay {open} title="Fill run variables" onclose={onCancel}>
  <div class="pf-fields">
    {#each asked as v, i (v.name)}
      <Field id={fieldId(i)} label={labelOf(v)} hint={v.description} error={errors[v.name]}>
        {#if v.type === "enum" && v.enumValues}
          <Select
            id={fieldId(i)}
            options={v.enumValues.map((opt) => ({ value: opt, label: opt }))}
            bind:value={() => valueOf(v), (x) => setValue(v, x)}
            invalid={!!errors[v.name]}
            describedBy={describedBy(i, v)}
            onchange={schedulePreview}
          />
        {:else if v.type === "multiline"}
          <Textarea
            id={fieldId(i)}
            rows={3}
            bind:value={() => valueOf(v), (x) => setValue(v, x)}
            invalid={!!errors[v.name]}
            describedBy={describedBy(i, v)}
            oninput={schedulePreview}
          />
        {:else}
          <Input
            id={fieldId(i)}
            inputmode={v.type === "number" ? "decimal" : "text"}
            bind:value={() => valueOf(v), (x) => setValue(v, x)}
            invalid={!!errors[v.name]}
            describedBy={describedBy(i, v)}
            oninput={schedulePreview}
          />
        {/if}
      </Field>
    {/each}
    {#if fromGlobal.length > 0}
      <div class="pf-global" role="group" aria-label="Filled from global variables">
        {#each fromGlobal as v (v.name)}<Chip data>{`{{${v.name}}}`} from global</Chip>{/each}
      </div>
    {/if}
  </div>

  {#if preview}
    <div class="pf-preview">
      <h3>Preview</h3>
      <pre>{preview}</pre>
      {#if previewUnresolved.length}
        <p class="pf-unresolved">Not filled yet: <span class="pf-data">{previewUnresolved.join(", ")}</span></p>
      {/if}
    </div>
  {/if}

  {#snippet actions()}
    <Button variant="ghost" onclick={onCancel}>Cancel</Button>
    <Button variant="primary" icon="play" onclick={submit}>Run</Button>
  {/snippet}
</Overlay>

<style>
  .pf-fields { display: grid; gap: 14px; }
  .pf-global { display: flex; flex-wrap: wrap; gap: 6px; }
  .pf-preview { display: grid; gap: 6px; margin-top: 16px; }
  .pf-preview h3 { margin: 0; font-size: var(--cortex-t-xs); font-weight: 500; color: var(--cortex-text-2); }
  .pf-preview pre {
    margin: 0;
    max-height: 160px;
    overflow-y: auto;
    padding: 8px 10px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .pf-unresolved { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-warn); }
  .pf-data { font-family: var(--cortex-font-data); }
</style>
