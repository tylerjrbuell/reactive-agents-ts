<script lang="ts">
  /**
   * The prompt editor's "Run settings this prompt brings": strategy, provider and model, workspace and
   * skills. Picking the prompt applies the ones set here to the agent config in hand; a blank one changes
   * nothing (`prompt-run-hints.ts`). The controls are the chat quick bar's own sources: the capability
   * manifest's strategies, the framework provider and model lists, the workspace field and skill lists.
   * Provider and model are one choice: the model list is the chosen provider's.
   */
  import { onMount } from "svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import WorkspaceField from "$lib/components/WorkspaceField.svelte";
  import { EMPTY_CATALOG, loadQuickbarCatalog, type QuickbarCatalog } from "$lib/chat-quickbar-data.js";
  import { fetchModelsForProvider, modelSelectOption, type UiModelOption } from "$lib/framework-models.js";
  import { loadProviders, type ProviderOption } from "$lib/providers.js";
  import { linesOf, withRunHints } from "$lib/prompt-run-hints.js";
  import type { PromptAttachments } from "$lib/prompt-attachments.js";

  interface Props {
    value: PromptAttachments;
    /** DOM id prefix, so a page with two editors stays valid. */
    id?: string;
  }
  let { value = $bindable(), id = "prs" }: Props = $props();

  const KEEP = "";
  let catalog = $state<QuickbarCatalog>(EMPTY_CATALOG);
  let providers = $state<readonly ProviderOption[]>([]);
  let models = $state<readonly UiModelOption[]>([]);
  let modelsFor = $state("");
  let pathsDraft = $state((value.skills?.paths ?? []).join("\n"));
  let activateDraft = $state((value.skills?.activate ?? []).join("\n"));

  onMount(() => {
    void loadQuickbarCatalog().then((c) => (catalog = c));
    void loadProviders().then((p) => (providers = p));
  });

  // The model list follows the chosen provider; a late answer for a provider no longer chosen is dropped.
  $effect(() => {
    const p = value.provider ?? "";
    if (p === "") {
      models = [];
      modelsFor = "";
      return;
    }
    void fetchModelsForProvider(p).then((r) => {
      if ((value.provider ?? "") === p) {
        models = r.options;
        modelsFor = p;
      }
    });
  });

  const strategyOptions = $derived([
    { value: KEEP, label: "Keep the current strategy" },
    ...catalog.strategies.map((s) => ({ value: s.value, label: s.label, description: s.description })),
    // A stored strategy the manifest no longer lists stays visible, so it can be changed.
    ...(value.strategy && !catalog.strategies.some((s) => s.value === value.strategy) ? [{ value: value.strategy, label: `${value.strategy} (not listed)` }] : []),
  ]);
  const providerOptions = $derived([
    { value: KEEP, label: "Keep the current provider and model" },
    ...providers.map((p) => ({ value: p.id, label: p.label })),
  ]);
  const modelOptions = $derived([
    { value: KEEP, label: "Keep the current model" },
    ...models.map(modelSelectOption),
    ...(value.model && modelsFor === value.provider && !models.some((m) => m.value === value.model) ? [{ value: value.model, label: `${value.model} (not listed)` }] : []),
  ]);

  // On every keystroke, so a Save right after typing never misses the last edit.
  const commitSkills = () => (value = withRunHints(value, { skills: { paths: linesOf(pathsDraft), activate: linesOf(activateDraft) } }));
</script>

<div class="prs" role="group" aria-labelledby="{id}-label">
  <span class="lbl" id="{id}-label">Run settings this prompt brings</span>
  <p class="hint">Picking the prompt sets these on the agent; anything left on "keep" changes nothing. Skills are added to the ones already set.</p>
  <div class="grid">
    <Field id="{id}-strategy" label="Strategy">
      <Select id="{id}-strategy" value={value.strategy ?? KEEP} options={strategyOptions} onchange={(v) => (value = withRunHints(value, { strategy: v }))} />
    </Field>
    <Field id="{id}-provider" label="Provider">
      <Select id="{id}-provider" value={value.provider ?? KEEP} options={providerOptions} onchange={(v) => (value = withRunHints(value, { provider: v }))} />
    </Field>
    {#if value.provider}
      <Field id="{id}-model" label="Model">
        <Select id="{id}-model" value={value.model ?? KEEP} options={modelOptions} onchange={(v) => (value = withRunHints(value, { model: v }))} />
      </Field>
    {/if}
    <Field id="{id}-workspace" label="Workspace" hint="The folder file tools and the shell work in." class="wide">
      <WorkspaceField id="{id}-workspace" value={value.workspace ?? ""} onChange={(p) => (value = withRunHints(value, { workspace: p }))} />
    </Field>
    <Field id="{id}-skill-names" label="Skills to activate" hint="One skill name per line." class="wide">
      <Textarea id="{id}-skill-names" bind:value={activateDraft} rows={2} placeholder="code-review" describedBy="{id}-skill-names-hint" oninput={commitSkills} />
    </Field>
    <Field id="{id}-skill-paths" label="Skill folders" hint="One folder per line; a relative one resolves against the workspace." class="wide">
      <Textarea id="{id}-skill-paths" bind:value={pathsDraft} rows={2} placeholder="./skills" describedBy="{id}-skill-paths-hint" oninput={commitSkills} />
    </Field>
  </div>
</div>

<style>
  .prs { display: grid; gap: 6px; }
  .lbl { font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .hint { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .grid :global(.wide) { grid-column: 1 / -1; }
</style>
