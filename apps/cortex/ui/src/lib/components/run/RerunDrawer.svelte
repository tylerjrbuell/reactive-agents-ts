<script lang="ts">
  /**
   * Rerun or Fork a run with one thing changed, from the run view. A Rerun repeats the run's task
   * and saved config as a NEW run; a Fork restarts a NEW run from this run's checkpoint at an
   * iteration, optionally with an edited instruction. The form starts from the original's values;
   * only what the person changes is sent, and "What will change" lists it against the original.
   * The origin run is never touched. Rules and requests: `lib/rerun-lineage.ts`.
   */
  import { onMount } from "svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import { EMPTY_CATALOG, loadQuickbarCatalog, type QuickbarCatalog } from "$lib/chat-quickbar-data.js";
  import { fetchModelsForProvider, modelSelectOption, type UiModelOption } from "$lib/framework-models.js";
  import { loadProviders, type ProviderOption } from "$lib/providers.js";
  import {
    changeRows,
    changesOfDraft,
    draftOfLaunch,
    forkAtOf,
    iterationCapHint,
    maxIterationsProblem,
    startFork,
    startRerun,
    type RerunDraft,
  } from "$lib/rerun-lineage.js";

  interface Props {
    open: boolean;
    runId: string;
    /** The run's saved launch config (`RunState.launchParams`). */
    launch: Record<string, unknown> | null;
    /** Set to fork from this run-view iteration; absent for a Rerun. */
    forkIteration?: number | undefined;
    onclose: () => void;
    /** A new run started: its id. The caller opens it. */
    onStarted: (runId: string, what: "rerun" | "fork") => void;
  }
  const { open, runId, launch, forkIteration, onclose, onStarted }: Props = $props();

  const KEEP = "";
  const fork = $derived(forkIteration !== undefined);
  const original = $derived(draftOfLaunch(launch));
  let draft = $state<RerunDraft>(draftOfLaunch(null));
  let catalog = $state<QuickbarCatalog>(EMPTY_CATALOG);
  let providers = $state<readonly ProviderOption[]>([]);
  let models = $state<readonly UiModelOption[]>([]);
  let modelsFor = $state("");
  let busy = $state(false);
  let error = $state("");

  onMount(() => {
    void loadQuickbarCatalog().then((c) => (catalog = c));
    void loadProviders().then((p) => (providers = p));
  });

  // A fresh form each time the drawer opens.
  $effect(() => {
    if (!open) return;
    draft = draftOfLaunch(launch);
    error = "";
    busy = false;
  });

  // The model list follows the provider in effect (the chosen one, else the original's); a late answer for another is dropped.
  const providerInEffect = $derived(draft.provider !== "" ? draft.provider : original.provider);
  $effect(() => {
    const p = providerInEffect;
    if (!open || p === "") {
      models = [];
      modelsFor = "";
      return;
    }
    void fetchModelsForProvider(p).then((r) => {
      if (providerInEffect === p) {
        models = r.options;
        modelsFor = p;
      }
    });
  });

  const providerOptions = $derived([
    { value: KEEP, label: original.provider ? `Keep ${original.provider}` : "Keep the original provider" },
    ...providers.map((p) => ({ value: p.id, label: p.label })),
  ]);
  const modelOptions = $derived([
    { value: KEEP, label: draft.provider !== "" && draft.provider !== original.provider ? "The provider's default model" : original.model ? `Keep ${original.model}` : "Keep the original model" },
    ...models.map(modelSelectOption),
    ...(draft.model && modelsFor === providerInEffect && !models.some((m) => m.value === draft.model) ? [{ value: draft.model, label: `${draft.model} (not listed)` }] : []),
  ]);
  const strategyOptions = $derived([
    { value: KEEP, label: original.strategy ? `Keep ${original.strategy}` : "Keep the original strategy" },
    ...catalog.strategies.map((s) => ({ value: s.value, label: s.label, description: s.description })),
  ]);

  const capProblem = $derived(maxIterationsProblem(draft.maxIterations));
  const changes = $derived(changesOfDraft(original, draft));
  const taskEdited = $derived(fork && draft.task.trim() !== "" && draft.task.trim() !== original.task.trim());
  const rows = $derived(changeRows(original, changes, taskEdited, fork));
  const verb = $derived(fork ? "Fork" : "Rerun");

  async function confirm() {
    if (busy || capProblem) return;
    busy = true;
    error = "";
    const result =
      forkIteration !== undefined
        ? await startFork(runId, forkAtOf(forkIteration), changes, taskEdited ? draft.task : undefined)
        : await startRerun(runId, changes);
    busy = false;
    if (result.ok) onStarted(result.runId, fork ? "fork" : "rerun");
    else error = result.error;
  }
</script>

<Overlay {open} kind="drawer" width={440} title={fork ? `Fork from iteration ${forkIteration}` : "Rerun with changes"} {onclose}>
  <div class="rr" data-testid="rerun-drawer">
    <p class="lede">
      {#if fork}
        Starts a new run from this run's saved state after iteration {forkIteration}. Every model call after that point is made again, live. This run is not changed.
      {:else}
        Runs the same task with the same saved config as a new run. This run is not changed. Change one thing to see what it does.
      {/if}
    </p>

    <Field id="rr-provider" label="Provider">
      <Select id="rr-provider" value={draft.provider} options={providerOptions} onchange={(v) => (draft = { ...draft, provider: v, model: "" })} />
    </Field>
    <Field id="rr-model" label="Model" hint="Changing the provider resets the model to that provider's default unless you pick one.">
      <Select id="rr-model" value={draft.model} options={modelOptions} onchange={(v) => (draft = { ...draft, model: v })} />
    </Field>
    <Field id="rr-strategy" label="Reasoning strategy">
      <Select id="rr-strategy" value={draft.strategy} options={strategyOptions} onchange={(v) => (draft = { ...draft, strategy: v })} />
    </Field>
    <Field id="rr-cap" label="Iteration cap" hint={iterationCapHint(fork)} {...(capProblem ? { error: capProblem } : {})}>
      <Input id="rr-cap" inputmode="numeric" placeholder={original.maxIterations || "default"} autocomplete="off" bind:value={draft.maxIterations} invalid={capProblem !== undefined} describedBy={capProblem ? "rr-cap-error" : "rr-cap-hint"} />
    </Field>
    {#if fork}
      <Field id="rr-task" label="Instruction" hint="Edit it to send the model a different instruction from this point.">
        <Textarea id="rr-task" rows={4} bind:value={draft.task} describedBy="rr-task-hint" />
      </Field>
    {/if}

    <section class="what" aria-label="What will change">
      <h3>What will change</h3>
      {#if rows.length === 0}
        <p class="none">Nothing. {verb} repeats the original exactly.</p>
      {:else}
        <ul>
          {#each rows as r (r.label)}
            <li><span class="k">{r.label}</span> <span class="data">{r.from}</span> to <span class="data new">{r.to}</span></li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if error}<p class="err" role="alert">{error}</p>{/if}
  </div>
  {#snippet actions()}
    <Button variant="ghost" onclick={onclose}>Cancel</Button>
    <Button variant="primary" icon={fork ? "steps" : "retry"} disabled={busy || capProblem !== undefined} onclick={() => void confirm()}>{busy ? "Starting…" : verb}</Button>
  {/snippet}
</Overlay>

<style>
  .rr { display: grid; gap: 14px; }
  .lede { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .what { padding: 10px 12px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); }
  h3 { margin: 0 0 6px; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
  li { font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .k { color: var(--cortex-text); font-weight: 500; }
  .data { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
  .new { color: var(--cortex-accent); }
  .none { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
  .err { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-bad); }
</style>
