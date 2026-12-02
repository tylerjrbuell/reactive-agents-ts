<script lang="ts">
  /**
   * One case set: its pass-rate trend, the run-set controls with live progress, and a row per case (the
   * latest verdict, what it is, its recent history and whether it regressed). Dumb: the page owns the data,
   * the polling and every request; this draws them.
   */
  import Panel from "$lib/components/kit/Panel.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Chip from "$lib/components/kit/Chip.svelte";
  import Meter from "$lib/components/kit/Meter.svelte";
  import EmptyState from "$lib/components/kit/EmptyState.svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import EvalTrend from "./EvalTrend.svelte";
  import VerdictBadge from "./VerdictBadge.svelte";
  import { checksSummary, progressLabel, regressed, verdictView, type BatchState, type EvalCase, type SetDetail } from "$lib/eval-cases.js";

  interface Props {
    detail: SetDetail;
    /** The batch in flight for this set, if any. */
    batch: BatchState | null;
    onRunSet: () => void;
    onRunSetWithChanges: () => void;
    onCancel: () => void;
    onOpenCase: (c: EvalCase) => void;
    onRunCase: (c: EvalCase) => void;
    onExport: () => void;
    onDeleteSet: () => void;
  }
  const { detail, batch, onRunSet, onRunSetWithChanges, onCancel, onOpenCase, onRunCase, onExport, onDeleteSet }: Props = $props();

  const running = $derived(batch !== null && batch.status === "running");
  const DOT: Record<string, string> = { pass: "var(--cortex-ok)", fail: "var(--cortex-bad)", inconclusive: "var(--cortex-warn)", error: "var(--cortex-warn)" };
  const configWords = (c: EvalCase): string =>
    [c.config.provider, c.config.model, c.config.strategy].filter((x): x is string => x !== undefined && x !== "").join(" · ");
</script>

<div class="sv" data-testid="eval-set-view">
  <Panel title="Pass rate over time">
    {#snippet actions()}
      <Button size="sm" icon="download" onclick={onExport} title="The set as a framework EvalSuite JSON">Export suite</Button>
      <Button size="sm" variant="ghost" icon="trash" onclick={onDeleteSet}>Delete set</Button>
    {/snippet}
    <EvalTrend points={detail.trend} />
  </Panel>

  <div class="bar" role="group" aria-label="Run this set">
    <Button variant="primary" icon="play" disabled={running || detail.cases.length === 0} onclick={onRunSet}>Run set</Button>
    <Button icon="edit" disabled={running || detail.cases.length === 0} onclick={onRunSetWithChanges}>Run with changes…</Button>
    {#if running && batch}
      <div class="prog" role="status" data-testid="eval-progress">
        <Meter value={batch.done} max={batch.total} label="Set run progress" live />
        <span>{progressLabel(batch)}</span>
        <Button size="sm" variant="ghost" onclick={onCancel}>Cancel</Button>
      </div>
    {:else if batch?.status === "cancelled"}
      <span class="muted">Cancelled after {progressLabel(batch)}.</span>
    {/if}
  </div>

  {#if detail.cases.length === 0}
    <EmptyState title="No cases in this set" description="Open a finished run and choose More actions, Save as eval case. Or use Save as eval case under a chat reply.">
      {#snippet actions()}
        <Button icon="runs" href="/runs">Go to Runs</Button>
        <Button icon="chat" href="/chat">Open a chat</Button>
      {/snippet}
    </EmptyState>
  {:else}
    <ul class="cases" aria-label="Cases">
      {#each detail.cases as c (c.id)}
        <li class="case" data-testid="eval-case-row" data-verdict={c.latest?.verdict ?? "none"}>
          <div class="main">
            <div class="top">
              {#if c.latest}<VerdictBadge verdict={c.latest.verdict} />{:else}<Badge tone="neutral">Not run</Badge>{/if}
              {#if regressed(c.history)}<Badge tone="bad">Regressed</Badge>{/if}
              <button type="button" class="nm" onclick={() => onOpenCase(c)}>{c.name}</button>
            </div>
            <p class="task">{c.task.length > 160 ? `${c.task.slice(0, 159)}…` : c.task}</p>
            <div class="meta">
              {#if configWords(c)}<Chip data>{configWords(c)}</Chip>{/if}
              <Chip>{c.expectations.length} expectation{c.expectations.length === 1 ? "" : "s"}</Chip>
              {#if c.latest}
                <span class="muted">{checksSummary(c.latest.checks)}{c.latest.error ? `: ${c.latest.error}` : ""}</span>
              {/if}
            </div>
          </div>
          <div class="side">
            <span class="hist" role="img" aria-label="Last {c.history.length} results, oldest first: {[...c.history].reverse().map((h) => verdictView(h.verdict).label).join(', ') || 'none'}">
              {#each [...c.history].reverse() as h (h.id)}
                <i style="background:{DOT[h.verdict] ?? 'var(--cortex-text-3)'}" use:tooltip={`${verdictView(h.verdict).label}, ${new Date(h.at).toLocaleString()}${h.model ? `, ${h.model}` : ""}`}></i>
              {/each}
            </span>
            <Button size="sm" icon="play" disabled={running} onclick={() => onRunCase(c)}>Run</Button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .sv { display: grid; gap: 16px; min-width: 0; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .prog { display: inline-flex; align-items: center; gap: 10px; min-width: 240px; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .muted { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .cases { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
  .case { display: flex; justify-content: space-between; gap: 16px; padding: 12px 14px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); }
  .main { display: grid; gap: 6px; min-width: 0; }
  .top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .nm { font: inherit; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
  .nm:hover { text-decoration: underline; }
  .nm:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  .task { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .side { display: flex; align-items: center; gap: 12px; flex: none; }
  .hist { display: inline-flex; gap: 3px; align-items: center; }
  .hist i { width: 8px; height: 18px; border-radius: 2px; display: block; }
</style>
