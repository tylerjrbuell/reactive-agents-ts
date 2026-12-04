<script lang="ts">
  /**
   * "Save as eval case": pin a finished run (or a chat turn) as a named case in a case set. Shows
   * what will be stored (task, config summary, anything left out because it held a credential), lets
   * the person write what the run must do, and saves. The case stores no secret
   * (`server/services/eval-case-source.ts`). Rules and requests: `lib/eval-cases.ts`.
   */
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import Field from "$lib/components/kit/Field.svelte";
  import Select from "$lib/components/kit/Select.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import ExpectationsEditor from "./ExpectationsEditor.svelte";
  import { toast } from "$lib/stores/toast-store.js";
  import {
    createCase,
    createSet,
    expectationsOfRows,
    fetchDraft,
    fetchSets,
    rowOfExpectation,
    newRow,
    type CaseDraft,
    type CaseSource,
    type ExpectationRow,
    type SetSummary,
  } from "$lib/eval-cases.js";

  interface Props {
    open: boolean;
    source: CaseSource;
    onclose: () => void;
    /** The case was saved into this set. */
    onSaved?: (setId: string, caseId: string) => void;
  }
  const { open, source, onclose, onSaved }: Props = $props();

  const NEW = "__new__";
  let draft = $state<CaseDraft | null>(null);
  let sets = $state<readonly SetSummary[]>([]);
  let loadError = $state("");
  let setChoice = $state(NEW);
  let newSetName = $state("Regression cases");
  let name = $state("");
  let task = $state("");
  let rows = $state<readonly ExpectationRow[]>([]);
  let busy = $state(false);
  let error = $state("");

  // A fresh form each time the drawer opens.
  $effect(() => {
    if (!open) return;
    const src = source;
    draft = null;
    loadError = "";
    error = "";
    busy = false;
    void Promise.all([fetchDraft(src), fetchSets()]).then(([d, s]) => {
      if (!d.ok) {
        loadError = d.error;
        return;
      }
      draft = d.data;
      name = d.data.name;
      task = d.data.task;
      rows = d.data.suggested.length > 0 ? d.data.suggested.map(rowOfExpectation) : [newRow()];
      sets = s.ok ? s.data.sets : [];
      setChoice = sets[0]?.id ?? NEW;
    });
  });

  const setOptions = $derived([...sets.map((s) => ({ value: s.id, label: `${s.name} (${s.caseCount})` })), { value: NEW, label: "A new set…" }]);
  const config = $derived(
    draft ? [draft.config.provider, draft.config.model, draft.config.strategy, draft.config.tools > 0 ? `${draft.config.tools} tool${draft.config.tools === 1 ? "" : "s"}` : undefined].filter((x): x is string => x !== undefined && x !== "").join(" · ") : "",
  );
  const check = $derived(expectationsOfRows(rows));

  async function save() {
    if (busy || !draft || !check.ok) return;
    busy = true;
    error = "";
    let setId = setChoice;
    if (setChoice === NEW) {
      const made = await createSet(newSetName.trim() || "Regression cases", "");
      if (!made.ok) {
        busy = false;
        error = made.error;
        return;
      }
      setId = made.data.id;
    }
    const saved = await createCase(setId, { name: name.trim(), task, expectations: check.expectations, source });
    busy = false;
    if (!saved.ok) {
      error = saved.error;
      return;
    }
    toast.success("Eval case saved", "Find it under Evals, and run it any time.");
    onSaved?.(setId, saved.data.id);
    onclose();
  }
</script>

<Overlay {open} kind="drawer" width={560} title="Save as eval case" {onclose}>
  <div class="sv" data-testid="save-eval-drawer">
    {#if loadError}
      <p class="err" role="alert">{loadError}</p>
    {:else if draft === null}
      <p class="muted" role="status">Reading the run…</p>
    {:else}
      <p class="lede">A case pins this task and config. Run it later, or against another model, and see which expectations still hold.</p>

      <Field id="sv-set" label="Case set">
        <Select id="sv-set" value={setChoice} options={setOptions} searchable={false} onchange={(v) => (setChoice = v)} />
      </Field>
      {#if setChoice === NEW}
        <Field id="sv-setname" label="New set name">
          <Input id="sv-setname" autocomplete="off" bind:value={newSetName} />
        </Field>
      {/if}
      <Field id="sv-name" label="Case name">
        <Input id="sv-name" autocomplete="off" bind:value={name} />
      </Field>
      <Field id="sv-task" label="Task" hint="The instruction every run of this case starts from.">
        <Textarea id="sv-task" rows={4} bind:value={task} describedBy="sv-task-hint" />
      </Field>

      <section class="ctx" aria-label="What the run did">
        <p><span class="k">Config</span> <span class="data">{config || "defaults"}</span></p>
        {#if draft.iterations !== undefined}
          <p><span class="k">Run</span> <span class="data">{draft.iterations} iteration{draft.iterations === 1 ? "" : "s"}, ${(draft.costUsd ?? 0).toFixed(4)}{#if draft.toolsCalled && draft.toolsCalled.length > 0}, tools: {draft.toolsCalled.join(", ")}{/if}</span></p>
        {/if}
        {#if draft.output}
          <p class="out"><span class="k">Answer</span> {draft.output.length > 240 ? `${draft.output.slice(0, 239)}…` : draft.output}</p>
        {/if}
        {#each draft.notes ?? [] as note (note)}
          <p class="note">{note}</p>
        {/each}
        {#if draft.dropped.length > 0}
          <p class="note">Not saved, because it held a credential or a URL secret: <span class="data">{draft.dropped.join(", ")}</span>. The case runs with your saved provider keys, as a rerun does.</p>
        {/if}
      </section>

      <Field id="sv-exp" label="Expectations" hint="What a passing run does. Each is checked and shown on its own; a rubric is asked only when every other check passes.">
        <ExpectationsEditor idBase="sv-exp" {rows} onchange={(r) => (rows = r)} suggestions={draft.suggested} />
      </Field>
      {#if !check.ok}<p class="muted">{check.error}</p>{/if}
      {#if error}<p class="err" role="alert">{error}</p>{/if}
    {/if}
  </div>
  {#snippet actions()}
    <Button variant="ghost" onclick={onclose}>Cancel</Button>
    <Button variant="primary" icon="check" disabled={busy || draft === null || !check.ok || task.trim() === ""} onclick={() => void save()}>{busy ? "Saving…" : "Save case"}</Button>
  {/snippet}
</Overlay>

<style>
  .sv { display: grid; gap: 14px; }
  .lede { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .muted { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .err { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-bad); }
  .ctx { display: grid; gap: 4px; padding: 10px 12px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); }
  .ctx p { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .k { color: var(--cortex-text); font-weight: 500; margin-right: 6px; }
  .data { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
  .note { color: var(--cortex-text-2); }
</style>
