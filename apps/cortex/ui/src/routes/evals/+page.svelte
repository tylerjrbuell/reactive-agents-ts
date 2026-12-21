<script lang="ts">
  /**
   * Evals: saved eval cases. A case pins a finished run (or a chat reply): its task, its secret-free
   * config and what it must do. A set of cases is a regression suite: run it, see pass or fail per
   * expectation, and watch the pass rate over time. The page owns the data, the URL (`?set=`) and the
   * polling of a running batch; `components/evals/` draw it and `lib/eval-cases.ts` holds the rules and
   * requests. Cases are saved from a run's More actions menu and from a chat reply.
   */
  import { onDestroy, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/stores";
  import CortexDeskShell from "$lib/components/CortexDeskShell.svelte";
  import PageHeader from "$lib/components/kit/PageHeader.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import EvalSetView from "$lib/components/evals/EvalSetView.svelte";
  import EvalCaseDrawer from "$lib/components/evals/EvalCaseDrawer.svelte";
  import EvalRunDrawer from "$lib/components/evals/EvalRunDrawer.svelte";
  import { confirmAction } from "$lib/stores/confirm-store.js";
  import { toast } from "$lib/stores/toast-store.js";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import type { RunChanges } from "$lib/rerun-lineage.js";
  import {
    cancelBatch, createSet, deleteSet, fetchBatch, fetchSet, fetchSets, needsAttention, passRateLabel, runCase, runSet, runSetGate,
    type BatchState, type EvalCase, type EvalSetGateResponse, type SetDetail, type SetSummary,
  } from "$lib/eval-cases.js";

  const selectedId = $derived($page.url.searchParams.get("set"));
  let sets = $state<readonly SetSummary[]>([]);
  let detail = $state<SetDetail | null>(null);
  let loading = $state(true);
  let error = $state("");
  let batch = $state<BatchState | null>(null);
  let gateResult = $state<EvalSetGateResponse | null>(null);
  let gateBusy = $state(false);
  let openCase = $state<EvalCase | null>(null);
  let runDrawer = $state<{ readonly scope: "case" | "set"; readonly caseId?: string } | null>(null);
  let newName = $state("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let followToken = 0;

  function stopFollow(): void {
    followToken += 1;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  async function loadSets(): Promise<void> {
    const r = await fetchSets();
    if (r.ok) sets = r.data.sets;
    else error = r.error;
    loading = false;
  }

  async function loadDetail(id: string): Promise<void> {
    const r = await fetchSet(id);
    // A newer selection wins.
    if (selectedId !== id) return;
    if (r.ok) {
      detail = r.data;
      error = "";
      if (openCase) openCase = r.data.cases.find((c) => c.id === openCase?.id) ?? null;
    } else {
      detail = null;
      error = r.error;
    }
  }

  onMount(async () => {
    await loadSets();
    if (!selectedId && sets[0]) await goto(`/evals?set=${encodeURIComponent(sets[0].id)}`, { replaceState: true });
  });
  onDestroy(() => stopFollow());

  $effect(() => {
    const id = selectedId;
    batch = null;
    gateResult = null;
    stopFollow();
    detail = null;
    if (id) void loadDetail(id);
  });

  const POLL_BASE_MS = 1000;
  const POLL_MAX_MS = 16_000;
  const POLL_MAX_FAILURES = 10;

  /** Follow a started batch until it ends, with exponential backoff on errors and a retry cap. */
  function follow(started: BatchState): void {
    batch = started;
    stopFollow();
    const token = followToken;
    let failures = 0;

    const schedule = (delayMs: number): void => {
      timer = setTimeout(async () => {
        if (token !== followToken) return;
        const r = await fetchBatch(started.batchId);
        if (token !== followToken) return;
        if (!r.ok) {
          failures += 1;
          if (failures >= POLL_MAX_FAILURES) {
            stopFollow();
            toast.error("Lost connection to eval run", "Reload the page to check its latest status.");
            return;
          }
          schedule(Math.min(POLL_MAX_MS, POLL_BASE_MS * 2 ** failures));
          return;
        }
        failures = 0;
        if (r.data.batch) batch = r.data.batch;
        if (r.data.batch && r.data.batch.status === "running") {
          schedule(POLL_BASE_MS);
          return;
        }
        stopFollow();
        const total = r.data.results.length;
        const passed = r.data.results.filter((x) => x.verdict === "pass").length;
        if (needsAttention(r.data.results)) toast.error("Eval run finished", `${passed} of ${total} passed. Open a case to see which expectation did not hold.`);
        else toast.success("Eval run finished", `${passed} of ${total} passed.`);
        if (selectedId) await loadDetail(selectedId);
        await loadSets();
        batch = null;
      }, delayMs);
    };

    schedule(POLL_BASE_MS);
  }

  async function start(scope: "case" | "set", caseId: string | undefined, changes: RunChanges, concurrency: number): Promise<void> {
    const id = selectedId;
    if (!id) return;
    const r = scope === "set" ? await runSet(id, changes, concurrency) : caseId ? await runCase(caseId, changes) : undefined;
    if (!r) return;
    runDrawer = null;
    if (!r.ok) {
      toast.error("Could not start the eval run", r.error);
      return;
    }
    openCase = null;
    follow(r.data);
  }

  async function addSet(): Promise<void> {
    const name = newName.trim();
    if (name === "") return;
    const r = await createSet(name, "");
    if (!r.ok) {
      toast.error("Could not create the set", r.error);
      return;
    }
    newName = "";
    await loadSets();
    await goto(`/evals?set=${encodeURIComponent(r.data.id)}`);
  }

  async function removeSet(): Promise<void> {
    if (!detail) return;
    const ok = await confirmAction({ title: `Delete ${detail.set.name}?`, message: "Its cases and every result are deleted. The runs the results graded stay in Runs.", confirmLabel: "Delete set" });
    if (!ok) return;
    const r = await deleteSet(detail.set.id);
    if (!r.ok) {
      toast.error("Could not delete the set", r.error);
      return;
    }
    await loadSets();
    await goto(sets[0] ? `/evals?set=${encodeURIComponent(sets[0].id)}` : "/evals", { replaceState: true });
  }

  function exportSuite(): void {
    if (detail) window.open(`${CORTEX_SERVER_URL}/api/evals/sets/${encodeURIComponent(detail.set.id)}/export`, "_blank", "noopener");
  }

  async function runRegressionGate(): Promise<void> {
    if (!detail || gateBusy) return;
    gateBusy = true;
    const r = await runSetGate(detail.set.id);
    gateBusy = false;
    if (!r.ok) {
      toast.error("Regression gate could not run", r.error);
      return;
    }
    gateResult = r.data;
    if (r.data.verdict.decision === "reject") {
      toast.error("Regression gate rejected", r.data.verdict.rationale);
    } else {
      toast.success("Regression gate finished", r.data.verdict.rationale);
    }
  }

  const empty = $derived(!loading && sets.length === 0 && !error);
</script>

<svelte:head>
  <title>Evals · Cortex</title>
</svelte:head>

<CortexDeskShell ambient={empty} class="bg-canvas">
  <div class="page">
    <div class="wrap">
      <PageHeader title="Evals" description="Pin a run as a case, say what it must do, and run the set again after every change.">
        {#snippet actions()}
          <IconButton icon="retry" label="Reload" disabled={loading} onclick={() => { void loadSets(); if (selectedId) void loadDetail(selectedId); }} />
        {/snippet}
      </PageHeader>
    </div>

    <div class="wrap body">
      {#if error && !detail}
        <p class="err" role="alert">{error}</p>
      {/if}
      {#if empty}
        <EmptyState hero title="No eval cases yet" description="Finish a run you trust, open its More actions menu and choose Save as eval case. The case keeps the task and config, and checks what you expect.">
          {#snippet actions()}
            <Button variant="primary" icon="runs" href="/runs">Go to Runs</Button>
            <Button icon="chat" href="/chat">Open a chat</Button>
          {/snippet}
        </EmptyState>
      {:else}
        <div class="cols">
          <nav class="sets" aria-label="Case sets">
            {#each sets as s (s.id)}
              <a class="set" class:on={s.id === selectedId} href="/evals?set={encodeURIComponent(s.id)}" aria-current={s.id === selectedId ? "true" : undefined} data-testid="eval-set-link">
                <span class="nm">{s.name}</span>
                <span class="sub">{s.caseCount} case{s.caseCount === 1 ? "" : "s"}{#if s.lastRun} · <Badge tone={s.lastRun.passRate >= 1 ? "ok" : "warn"} data>{passRateLabel(s.lastRun.passRate)}</Badge>{/if}</span>
              </a>
            {/each}
            <form class="new" onsubmit={(e) => { e.preventDefault(); void addSet(); }}>
              <Input id="new-set" aria-label="New set name" placeholder="New set name" autocomplete="off" bind:value={newName} />
              <Button size="field" icon="plus" type="submit" disabled={newName.trim() === ""}>Add</Button>
            </form>
          </nav>

          <section class="main" aria-label="Selected set">
            {#if detail}
              <h2>{detail.set.name}</h2>
              <EvalSetView
                {detail}
                {batch}
                {gateResult}
                {gateBusy}
                onRunSet={() => void start("set", undefined, {}, 1)}
                onRunSetWithChanges={() => (runDrawer = { scope: "set" })}
                onRunGate={() => void runRegressionGate()}
                onCancel={() => batch && void cancelBatch(batch.batchId)}
                onOpenCase={(c) => (openCase = c)}
                onRunCase={(c) => (runDrawer = { scope: "case", caseId: c.id })}
                onExport={exportSuite}
                onDeleteSet={() => void removeSet()}
              />
            {:else if !error}
              <p class="muted" role="status">Loading the set…</p>
            {/if}
          </section>
        </div>
      {/if}
    </div>
  </div>
</CortexDeskShell>

<EvalCaseDrawer value={openCase} onclose={() => (openCase = null)} onChanged={() => selectedId && void loadDetail(selectedId)} onRun={(c) => (runDrawer = { scope: "case", caseId: c.id })} />
<EvalRunDrawer
  open={runDrawer !== null}
  scope={runDrawer?.scope ?? "set"}
  maxConcurrency={detail?.limits.maxConcurrency ?? 3}
  onclose={() => (runDrawer = null)}
  onStart={(changes, concurrency) => start(runDrawer?.scope ?? "set", runDrawer?.caseId, changes, concurrency)}
/>

<style>
  .page { position: relative; z-index: 1; height: 100%; min-height: 0; overflow-y: auto; }
  .wrap { max-width: 1280px; margin: 0 auto; }
  .body { padding: 0 32px 48px; }
  .cols { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 24px; align-items: start; }
  .sets { display: grid; gap: 6px; min-width: 0; }
  .set { display: grid; gap: 2px; padding: 10px 12px; border-radius: var(--cortex-r-ctl); border: 1px solid var(--cortex-line); background: var(--cortex-surface-1); text-decoration: none; color: var(--cortex-text); }
  .set:hover { border-color: var(--cortex-line-strong); }
  .set.on { background: var(--cortex-surface-2); border-color: var(--cortex-line-strong); }
  .set:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; }
  .nm { font-size: var(--cortex-t-sm); font-weight: 600; overflow-wrap: anywhere; }
  .sub { display: flex; align-items: center; gap: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .new { display: flex; gap: 6px; margin-top: 6px; }
  .new > :global(:first-child) { flex: 1; min-width: 0; }
  .main { min-width: 0; display: grid; gap: 12px; }
  h2 { margin: 0; font-size: var(--cortex-t-lg); font-weight: 600; color: var(--cortex-text); overflow-wrap: anywhere; }
  .muted { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .err { margin: 12px 0; font-size: var(--cortex-t-sm); color: var(--cortex-bad); }
  @media (max-width: 860px) { .cols { grid-template-columns: minmax(0, 1fr); } .body { padding: 0 16px 32px; } }
</style>
