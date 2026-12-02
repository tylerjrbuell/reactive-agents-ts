<script lang="ts">
  /**
   * Run a case (or a whole set) with one thing changed: provider, model, strategy or iteration cap. It is
   * the Rerun mechanism (`lib/rerun-lineage.ts`): only what the person sets is sent, the case's own saved
   * config is the rest. A set run can also go several cases at a time (up to the server's limit).
   */
  import { onMount } from "svelte";
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import { EMPTY_CATALOG, loadQuickbarCatalog, type QuickbarCatalog } from "$lib/chat-quickbar-data.js";
  import { fetchModelsForProvider, modelSelectOption, type UiModelOption } from "$lib/framework-models.js";
  import { loadProviders, type ProviderOption } from "$lib/providers.js";
  import { changeRows, changesOfDraft, draftOfLaunch, maxIterationsProblem, type RerunDraft, type RunChanges } from "$lib/rerun-lineage.js";

  interface Props {
    open: boolean;
    /** `set` shows the concurrency field. */
    scope: "case" | "set";
    maxConcurrency?: number;
    onclose: () => void;
    onStart: (changes: RunChanges, concurrency: number) => void | Promise<void>;
  }
  const { open, scope, maxConcurrency = 3, onclose, onStart }: Props = $props();

  const KEEP = "";
  const blank = draftOfLaunch(null);
  let draft = $state<RerunDraft>(blank);
  let concurrency = $state("1");
  let catalog = $state<QuickbarCatalog>(EMPTY_CATALOG);
  let providers = $state<readonly ProviderOption[]>([]);
  let models = $state<readonly UiModelOption[]>([]);
  let busy = $state(false);

  onMount(() => {
    void loadQuickbarCatalog().then((c) => (catalog = c));
    void loadProviders().then((p) => (providers = p));
  });
  $effect(() => {
    if (!open) return;
    draft = blank;
    concurrency = "1";
    busy = false;
  });
  $effect(() => {
    const p = draft.provider;
    if (!open || p === "") {
      models = [];
      return;
    }
    void fetchModelsForProvider(p).then((r) => {
      if (draft.provider === p) models = r.options;
    });
  });

  const providerOptions = $derived([{ value: KEEP, label: "Each case's own provider" }, ...providers.map((p) => ({ value: p.id, label: p.label }))]);
  const modelOptions = $derived([
    { value: KEEP, label: draft.provider !== "" ? "The provider's default model" : "Each case's own model" },
    ...models.map(modelSelectOption),
    ...(draft.model && !models.some((m) => m.value === draft.model) ? [{ value: draft.model, label: `${draft.model} (not listed)` }] : []),
  ]);
  const strategyOptions = $derived([{ value: KEEP, label: "Each case's own strategy" }, ...catalog.strategies.map((s) => ({ value: s.value, label: s.label, description: s.description }))]);
  const capProblem = $derived(maxIterationsProblem(draft.maxIterations));
  const changes = $derived(changesOfDraft(blank, draft));
  const rows = $derived(changeRows(blank, changes));
  const width = $derived(Math.max(1, Math.min(Number.parseInt(concurrency, 10) || 1, maxConcurrency)));

  async function go() {
    if (busy || capProblem) return;
    busy = true;
    await onStart(changes, scope === "set" ? width : 1);
    busy = false;
  }
</script>

<Overlay {open} kind="drawer" width={440} title={scope === "set" ? "Run set with changes" : "Run case with changes"} {onclose}>
  <div class="rd" data-testid="eval-run-drawer">
    <p class="lede">Runs the saved task and config as new runs and grades them. Change one thing to see whether the expectations still hold, for example on a different model.</p>
    <Field id="er-provider" label="Provider">
      <Select id="er-provider" value={draft.provider} options={providerOptions} onchange={(v) => (draft = { ...draft, provider: v, model: "" })} />
    </Field>
    <Field id="er-model" label="Model" hint="Changing the provider resets the model to that provider's default unless you pick one.">
      <Select id="er-model" value={draft.model} options={modelOptions} onchange={(v) => (draft = { ...draft, model: v })} />
    </Field>
    <Field id="er-strategy" label="Reasoning strategy">
      <Select id="er-strategy" value={draft.strategy} options={strategyOptions} onchange={(v) => (draft = { ...draft, strategy: v })} />
    </Field>
    <Field id="er-cap" label="Iteration cap" hint="Blank keeps each case's own cap." {...(capProblem ? { error: capProblem } : {})}>
      <Input id="er-cap" inputmode="numeric" autocomplete="off" bind:value={draft.maxIterations} invalid={capProblem !== undefined} describedBy={capProblem ? "er-cap-error" : "er-cap-hint"} />
    </Field>
    {#if scope === "set"}
      <Field id="er-conc" label="Cases at once" hint="Up to {maxConcurrency}. Each is a full run, so more at once spends faster.">
        <Input id="er-conc" inputmode="numeric" autocomplete="off" bind:value={concurrency} describedBy="er-conc-hint" />
      </Field>
    {/if}
    <section class="what" aria-label="What will change">
      <h3>What will change</h3>
      {#if rows.length === 0}
        <p class="none">Nothing. Each case runs exactly as saved.</p>
      {:else}
        <ul>
          {#each rows as r (r.label)}
            <li><span class="k">{r.label}</span> <span class="data new">{r.to}</span></li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
  {#snippet actions()}
    <Button variant="ghost" onclick={onclose}>Cancel</Button>
    <Button variant="primary" icon="play" disabled={busy || capProblem !== undefined} onclick={() => void go()}>{busy ? "Starting…" : "Run"}</Button>
  {/snippet}
</Overlay>

<style>
  .rd { display: grid; gap: 14px; }
  .lede { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .what { padding: 10px 12px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); }
  h3 { margin: 0 0 6px; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
  li { font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .k { color: var(--cortex-text); font-weight: 500; }
  .data { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
  .new { color: var(--cortex-accent); }
  .none { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
</style>
