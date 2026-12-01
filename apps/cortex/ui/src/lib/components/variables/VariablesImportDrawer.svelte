<script lang="ts">
  /**
   * Import the Variables list from a `cortex-variables` file: pick or paste, choose what happens to a name that
   * is already defined (and decide any variable on its own in the plan), preview (`VariablesPlan`), then
   * import. Preview and import use the same server plan, so what you see is what is written. Secrets in the
   * file are names only: they are listed as needing a value here, never created.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import VariablesPlan from "./VariablesPlan.svelte";
  import { applyVariablesImport, previewVariablesImport, type VariablesApplied, type VariablesPreview } from "$lib/variables-file.js";
  import { transferFailureLines } from "$lib/prompt-transfer.js";
  import { COLLISION_CHOICES, defaultChoices, withDecision, type ChoicesView } from "$lib/variables-transfer.js";

  interface Props {
    /** Called after variables were written; the host reloads its list and closes the drawer. */
    onImported: (result: VariablesApplied) => void;
    onclose: () => void;
  }
  const { onImported, onclose }: Props = $props();

  const uid = $props.id();
  let text = $state("");
  let choices = $state<ChoicesView>(defaultChoices());
  let preview = $state<VariablesPreview | null>(null);
  let failure = $state<string[]>([]);
  let busy = $state(false);
  let fileInput: HTMLInputElement | undefined = $state();

  async function runPreview(): Promise<void> {
    busy = true;
    failure = [];
    const r = await previewVariablesImport(text, choices);
    busy = false;
    if (r.ok) preview = r.value;
    else {
      preview = null;
      failure = transferFailureLines(r);
    }
  }

  async function pickFile(e: Event): Promise<void> {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    text = await file.text();
    choices = defaultChoices();
    await runPreview();
  }

  function pickCollision(v: string): void {
    const c = COLLISION_CHOICES.find((o) => o.value === v);
    if (c) choices = { ...choices, collision: c.value };
    if (preview) void runPreview();
  }

  async function runImport(): Promise<void> {
    busy = true;
    failure = [];
    const r = await applyVariablesImport(text, choices);
    busy = false;
    if (r.ok) onImported(r.value);
    else failure = transferFailureLines(r);
  }

  const writes = $derived(preview ? preview.plan.counts.create + preview.plan.counts.rename + preview.plan.counts.overwrite : 0);
</script>

<Overlay open title="Import variables" {onclose} width={640}>
  <div class="flex flex-col gap-3">
    <p class="m-0 text-[13px] text-text-2">Choose a variables file exported from Cortex, or paste its text. You see what will happen before anything is saved.</p>
    <div class="flex items-center gap-2">
      <input bind:this={fileInput} type="file" accept=".json,application/json" class="sr-only" onchange={pickFile} data-testid="variables-import-file" aria-label="Choose a variables file" />
      <Button size="sm" icon="file" onclick={() => fileInput?.click()}>Choose a file</Button>
    </div>
    <Textarea
      id="{uid}-text"
      mono
      rows={6}
      bind:value={text}
      aria-label="Variables file text"
      placeholder={'{ "format": "cortex-variables", "version": 1, "variables": [ ... ] }'}
      oninput={() => {
        preview = null;
        failure = [];
        choices = defaultChoices();
      }}
      data-testid="variables-import-text"
    />
    <Field id="{uid}-collision" label="When a variable with the same name already has a different value" hint={COLLISION_CHOICES.find((o) => o.value === choices.collision)?.description ?? ""}>
      <Select id="{uid}-collision" value={choices.collision} options={COLLISION_CHOICES.map((o) => ({ value: o.value, label: o.label }))} onchange={pickCollision} />
    </Field>

    {#if failure.length > 0}
      <div class="flex flex-col gap-1 text-[13px] text-bad" role="alert" data-testid="variables-import-error">
        {#each failure as line, i (i)}
          <p class="m-0">{line}</p>
        {/each}
      </div>
    {/if}

    {#if preview}
      <VariablesPlan
        plan={preview.plan}
        disabled={busy}
        onchoose={(name, value) => {
          choices = withDecision(choices, name, value);
          void runPreview();
        }}
      />
      {#if preview.problems.length > 0}
        <ul class="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-text-3" aria-label="Not importable">
          {#each preview.problems as p (p.position)}
            <li>Variable {p.position}{p.name ? ` (${p.name})` : ""}: {p.message}</li>
          {/each}
        </ul>
      {/if}
    {/if}
  </div>

  {#snippet actions()}
    <Button variant="ghost" onclick={onclose}>Cancel</Button>
    {#if preview}
      <Button variant="primary" disabled={busy || writes === 0} onclick={() => void runImport()} data-testid="variables-import-apply">
        {writes === 0 ? "Nothing to import" : `Import ${writes} ${writes === 1 ? "variable" : "variables"}`}
      </Button>
    {:else}
      <Button variant="primary" disabled={busy || text.trim() === ""} onclick={() => void runPreview()} data-testid="variables-import-preview">Preview</Button>
    {/if}
  {/snippet}
</Overlay>
