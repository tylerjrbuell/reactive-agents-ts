<script lang="ts">
  /**
   * One eval case: its task and expectations (editable), and every result it has had, newest first. A
   * result shows each expectation's verdict on its own, the run it graded (open it, or compare it with the
   * run the case was saved from), the model, iterations and cost.
   */
  import Overlay from "$lib/components/kit/Overlay.svelte";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import Field from "$lib/components/kit/Field.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import Textarea from "$lib/components/kit/Textarea.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import VerdictBadge from "./VerdictBadge.svelte";
  import ExpectationsEditor from "./ExpectationsEditor.svelte";
  import { compareHref } from "$lib/run-compare.js";
  import { changesWords } from "$lib/rerun-lineage.js";
  import { toast } from "$lib/stores/toast-store.js";
  import {
    checksSummary,
    deleteCase,
    describeExpectation,
    expectationsOfRows,
    fetchCaseResults,
    ledgerDimensionLabel,
    rowOfExpectation,
    updateCase,
    type EvalCase,
    type EvalResult,
    type ExpectationRow,
  } from "$lib/eval-cases.js";
  import { tooltip } from "$lib/actions/tooltip.js";

  interface Props {
    /** The case to show; `null` closes the drawer. */
    value: EvalCase | null;
    onclose: () => void;
    /** The case was edited or deleted: the page reloads the set. */
    onChanged: () => void;
    /** Run this case now (opens the run options). */
    onRun: (c: EvalCase) => void;
  }
  const { value, onclose, onChanged, onRun }: Props = $props();

  let name = $state("");
  let task = $state("");
  let rows = $state<readonly ExpectationRow[]>([]);
  let results = $state<readonly EvalResult[]>([]);
  let busy = $state(false);
  let error = $state("");

  $effect(() => {
    const c = value;
    if (!c) return;
    name = c.name;
    task = c.task;
    rows = c.expectations.map(rowOfExpectation);
    error = "";
    busy = false;
    results = [];
    void fetchCaseResults(c.id).then((r) => {
      if (value?.id === c.id && r.ok) results = r.data.results;
    });
  });

  const check = $derived(expectationsOfRows(rows));
  const dirty = $derived(value !== null && (name.trim() !== value.name || task.trim() !== value.task || JSON.stringify(check.ok ? check.expectations : null) !== JSON.stringify(value.expectations)));

  async function save() {
    if (!value || !check.ok || busy) return;
    busy = true;
    error = "";
    const r = await updateCase(value.id, { name: name.trim(), task, expectations: check.expectations });
    busy = false;
    if (!r.ok) {
      error = r.error;
      return;
    }
    toast.success("Case saved", name.trim());
    onChanged();
  }

  async function remove() {
    if (!value || busy) return;
    const ok = await confirmAction({
      title: `Delete ${value.name}?`,
      message: "The case and its results are deleted. This cannot be undone.",
      confirmLabel: "Delete case",
    });
    if (!ok) return;
    busy = true;
    const r = await deleteCase(value.id);
    busy = false;
    if (!r.ok) {
      error = r.error;
      return;
    }
    toast.success("Case deleted", value.name);
    onChanged();
    onclose();
  }

  const when = (at: number): string => new Date(at).toLocaleString();
</script>

<Overlay open={value !== null} kind="drawer" width={620} title={value ? `Case: ${value.name}` : "Case"} {onclose}>
  {#if value}
    <div class="cd" data-testid="eval-case-drawer">
      <Field id="cd-name" label="Name">
        <Input id="cd-name" autocomplete="off" bind:value={name} />
      </Field>
      <Field id="cd-task" label="Task">
        <Textarea id="cd-task" rows={3} bind:value={task} />
      </Field>
      <Field id="cd-exp" label="Expectations">
        <ExpectationsEditor idBase="cd-exp" {rows} onchange={(r) => (rows = r)} />
      </Field>
      {#if !check.ok}<p class="muted">{check.error}</p>{/if}
      {#if error}<p class="err" role="alert">{error}</p>{/if}

      <section aria-label="Results" class="res">
        <h3>Results ({results.length})</h3>
        {#if results.length === 0}
          <p class="muted">This case has not been run yet.</p>
        {/if}
        {#each results as r (r.id)}
          <article class="r" data-testid="eval-result" data-verdict={r.verdict}>
            <header>
              <VerdictBadge verdict={r.verdict} />
              <span class="data">{when(r.startedAt)}</span>
              {#if r.model}<span class="data">{r.provider ? `${r.provider} / ` : ""}{r.model}</span>{/if}
              {#if r.override}<span class="muted">changed: {changesWords(r.override)}</span>{/if}
            </header>
            {#if r.error}<p class="err">{r.error}</p>{/if}
            {#if r.checks.length > 0}
              <p class="muted">{checksSummary(r.checks)}</p>
              <ul>
                {#each r.checks as c, i (i)}
                  <li><VerdictBadge verdict={c.verdict} /> <span class="what">{describeExpectation(c.expectation)}</span>{#if c.verdict !== "pass" || c.expectation.kind === "rubric"}<span class="why">{c.detail}</span>{/if}</li>
                {/each}
              </ul>
            {/if}
            {#if r.ledgerDimensions && r.ledgerDimensions.length > 0}
              <div class="dims" data-testid="eval-result-ledger-dimensions">
                {#each r.ledgerDimensions as dim (dim.dimension)}
                  <span class="dim-pill" use:tooltip={dim.details ?? `${dim.dimension}: ${Math.round(dim.score * 100)}%`}>
                    <span class="dim-lbl">{ledgerDimensionLabel(dim.dimension)}</span>
                    <span class="dim-val">{Math.round(dim.score * 100)}%</span>
                  </span>
                {/each}
              </div>
            {/if}
            <footer>
              <span class="data">{r.iterations} iteration{r.iterations === 1 ? "" : "s"} · ${r.costUsd.toFixed(4)}{r.costComplete ? "" : " or more"}{r.judgeCostUsd > 0 ? ` + $${r.judgeCostUsd.toFixed(4)} judge` : ""}</span>
              {#if r.runId}
                <Button size="sm" icon="external" href="/run/{r.runId}">Open run</Button>
                {#if value.sourceRunId}<Button size="sm" icon="steps" href={compareHref(value.sourceRunId, r.runId)}>Compare with the saved run</Button>{/if}
              {/if}
            </footer>
          </article>
        {/each}
      </section>
    </div>
  {/if}
  {#snippet actions()}
    <Button variant="danger" icon="trash" disabled={busy} onclick={() => void remove()}>Delete</Button>
    <Button icon="play" onclick={() => value && onRun(value)}>Run…</Button>
    <Button variant="primary" icon="check" disabled={busy || !dirty || !check.ok || task.trim() === "" || name.trim() === ""} onclick={() => void save()}>Save changes</Button>
  {/snippet}
</Overlay>

<style>
  .cd { display: grid; gap: 14px; }
  .muted { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .err { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-bad); }
  .data { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  h3 { margin: 0 0 8px; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .res { display: grid; gap: 10px; }
  .r { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); }
  header, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
  li { display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 4px 8px; font-size: var(--cortex-t-sm); color: var(--cortex-text); }
  .why { grid-column: 2; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .dims { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .dim-pill { display: inline-flex; align-items: center; gap: 5px; padding: 2px 7px; border-radius: var(--cortex-r-chip); border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); font-size: var(--cortex-t-2xs); }
  .dim-lbl { color: var(--cortex-text-2); }
  .dim-val { font-family: var(--cortex-font-data); font-variant-numeric: tabular-nums; color: var(--cortex-text); }
</style>
