<script lang="ts">
  /**
   * Import prompts from a file or pasted text: pick or paste, choose what happens to a name that is already
   * saved, preview the plan (`PromptImportPlan`), then import. The preview and the import use the same server
   * plan, so what the preview says is what is written; a change of the collision choice re-previews.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import PromptImportPlan from "./PromptImportPlan.svelte";
  import VariablesPlan from "$lib/components/variables/VariablesPlan.svelte";
  import { defaultChoices, withDecision } from "$lib/variables-transfer.js";
  import {
    COLLISION_OPTIONS,
    applyPromptImport,
    importWriteCount,
    previewPromptImport,
    transferFailureLines,
    type AppliedView,
    type Collision,
    type PreviewView,
  } from "$lib/prompt-transfer.js";

  interface Props {
    /** Called with the result after prompts were written; the host reloads its list and closes the drawer. */
    onImported: (result: AppliedView) => void;
    onclose: () => void;
  }
  const { onImported, onclose }: Props = $props();

  const uid = $props.id();
  let text = $state("");
  let collision = $state<Collision>("skip");
  let preview = $state<PreviewView | null>(null);
  let failure = $state<string[]>([]);
  let busy = $state(false);
  let fileInput: HTMLInputElement | undefined = $state();
  /** The importer's choices for the file's variables (create, keep or replace, rename, skip, map). */
  let choices = $state(defaultChoices());

  async function runPreview(): Promise<void> {
    busy = true;
    failure = [];
    const r = await previewPromptImport(text, collision, undefined, choices);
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
    await runPreview();
  }

  function pickCollision(v: string): void {
    collision = COLLISION_OPTIONS.find((o) => o.value === v)?.value ?? collision;
    if (preview) void runPreview();
  }

  async function runImport(): Promise<void> {
    busy = true;
    failure = [];
    const r = await applyPromptImport(text, collision, undefined, choices);
    busy = false;
    if (r.ok) onImported(r.value);
    else failure = transferFailureLines(r);
  }

  const writes = $derived(preview ? importWriteCount(preview.plan.counts) : 0);
</script>

<Overlay open title="Import prompts" {onclose} width={640}>
  <div class="flex flex-col gap-3">
    <p class="m-0 text-[13px] text-text-2">Choose a prompt file exported from Cortex, or paste its text. You see what will happen before anything is saved.</p>
    <div class="flex items-center gap-2">
      <input bind:this={fileInput} type="file" accept=".json,application/json" class="sr-only" onchange={pickFile} data-testid="prompt-import-file" aria-label="Choose a prompt file" />
      <Button size="sm" icon="file" onclick={() => fileInput?.click()}>Choose a file</Button>
    </div>
    <Textarea
      id="{uid}-text"
      mono
      rows={6}
      bind:value={text}
      aria-label="Prompt file text"
      placeholder={'{ "format": "cortex-prompts", "version": 1, "prompts": [ ... ] }'}
      oninput={() => {
        preview = null;
        failure = [];
        choices = defaultChoices();
      }}
      data-testid="prompt-import-text"
    />
    <Field id="{uid}-collision" label="When a prompt with the same name is already saved" hint={COLLISION_OPTIONS.find((o) => o.value === collision)?.description ?? ""}>
      <Select id="{uid}-collision" value={collision} options={COLLISION_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} onchange={pickCollision} />
    </Field>

    {#if failure.length > 0}
      <div class="flex flex-col gap-1 text-[13px] text-bad" role="alert" data-testid="prompt-import-error">
        {#each failure as line, i (i)}
          <p class="m-0">{line}</p>
        {/each}
      </div>
    {/if}

    {#if preview}
      <PromptImportPlan plan={preview.plan} problems={preview.problems} />
      {#if preview.variables}
        <VariablesPlan
          plan={preview.variables}
          disabled={busy}
          onchoose={(name, value) => {
            choices = withDecision(choices, name, value);
            void runPreview();
          }}
        />
      {/if}
    {/if}
  </div>

  {#snippet actions()}
    <Button variant="ghost" onclick={onclose}>Cancel</Button>
    {#if preview}
      <Button variant="primary" disabled={busy || writes === 0} onclick={() => void runImport()} data-testid="prompt-import-apply">
        {writes === 0 ? "Nothing to import" : `Import ${writes} ${writes === 1 ? "prompt" : "prompts"}`}
      </Button>
    {:else}
      <Button variant="primary" disabled={busy || text.trim() === ""} onclick={() => void runPreview()} data-testid="prompt-import-preview">Preview</Button>
    {/if}
  {/snippet}
</Overlay>
