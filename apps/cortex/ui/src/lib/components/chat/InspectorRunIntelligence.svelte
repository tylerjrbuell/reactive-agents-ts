<script lang="ts">
  /**
   * Unified right-side Inspector Run Intelligence section:
   * - Entropy Trajectory mini-sparkline (`EntropyLine`) + trajectory-shape badge
   *   (from recorded `EntropyScored` events; honest note when unrecorded).
   * - C5 `RunAssessment` verification status badge (`verified` / `errored` / `skipped`,
   *   zero fabricated scores).
   * - Crisp "Promote to Eval" button on completed runs opening `SaveEvalCaseDrawer`.
   */
  import { untrack } from "svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import EntropyLine from "$lib/components/kit/EntropyLine.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import SaveEvalCaseDrawer from "$lib/components/evals/SaveEvalCaseDrawer.svelte";
  import {
    assessmentBadgeView,
    fetchRunAssessment,
    verificationBadgeView,
    type RunAssessmentResult,
  } from "$lib/run-assessment.js";
  import { trajectoryView, type EntropyTrajectory } from "$lib/run-view.js";
  import { storedReceiptOf } from "$lib/answer-flag.js";
  import { shouldFetchRunReceipt } from "$lib/run-receipt.js";
  import { canonicalRunsStore } from "$lib/stores/canonical-runs.js";

  interface Props {
    runId: string;
    status: string;
  }

  let { runId, status }: Props = $props();

  let result = $state<RunAssessmentResult | null>(null);
  let loading = $state(true);
  let promoting = $state(false);
  let receipt = $state<Record<string, unknown> | null>(null);

  $effect(() => {
    // A receipt lands when the run ends, so a status change asks again.
    const id = runId;
    const reloadKey = `${status}:0`;
    let stale = false;
    receipt = null;
    if (!shouldFetchRunReceipt(id, reloadKey)) return;
    storedReceiptOf(id)
      .then((r) => {
        if (!stale) receipt = r;
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  });

  $effect(() => {
    const id = runId;
    const ctrl = new AbortController();
    untrack(() => {
      loading = true;
      void fetchRunAssessment(id, undefined, fetch, ctrl.signal)
        .then((res) => {
          if (!ctrl.signal.aborted) {
            result = res;
            canonicalRunsStore.reconcileFromAssessment(id, res);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) result = null;
        })
        .finally(() => {
          if (!ctrl.signal.aborted) loading = false;
        });
    });
    return () => ctrl.abort();
  });

  function toEntropyTrajectory(raw: string | null | undefined): EntropyTrajectory {
    const up = (raw ?? "").trim().toUpperCase();
    if (up === "CONVERGING" || up === "EXPLORING" || up === "STRESSED" || up === "DIVERGING") {
      return up;
    }
    return "EXPLORING";
  }

  const verification = $derived(verificationBadgeView(result?.verificationStatus));
  const verdict = $derived(assessmentBadgeView(result, receipt));
  const entropy = $derived(result?.entropySeries ?? []);
  const trend = $derived(trajectoryView(toEntropyTrajectory(result?.trajectoryShape)));
  const canPromote = $derived(status === "completed" || result?.assessment.outcome === "completed");
</script>

<div class="iri-wrap" data-testid="inspector-run-intelligence">
  <div class="iri-row">
    <span class="iri-label">
      <Icon name="checklist" size="sm" />
      <span>Verification</span>
    </span>
    <div class="iri-badges">
      {#if loading && !result}
        <Badge tone="neutral">Loading…</Badge>
      {:else}
        <span data-testid="inspector-c5-verification-badge">
          <Badge tone={verification.tone}>{verification.label}</Badge>
        </span>
        {#if result?.evaluated}
          <Badge tone={verdict.tone}>{verdict.label}</Badge>
        {/if}
      {/if}
    </div>
  </div>

  <div class="iri-entropy" data-testid="inspector-entropy-trajectory">
    <div class="iri-row">
      <span class="iri-label">
        <Icon name="signal" size="sm" />
        <span>Entropy trajectory</span>
      </span>
      {#if entropy.length > 0}
        <span data-testid="inspector-trajectory-badge">
          <Badge tone={trend.tone}>{trend.label}</Badge>
        </span>
      {/if}
    </div>
    {#if entropy.length > 0}
      <EntropyLine values={entropy} width={180} height={32} label="Run entropy trajectory" />
    {:else if !loading}
      <p class="iri-note">No EntropyScored steps recorded for this run.</p>
    {/if}
  </div>

  {#if canPromote}
    <div class="iri-actions">
      <Button
        size="sm"
        variant="default"
        icon="checklist"
        onclick={() => { promoting = true; }}
        data-testid="inspector-promote-eval"
      >
        Promote to Eval
      </Button>
    </div>
  {/if}
</div>

{#if promoting}
  <SaveEvalCaseDrawer open={promoting} source={{ runId }} onclose={() => { promoting = false; }} />
{/if}

<style>
  .iri-wrap {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--cortex-line);
  }
  .iri-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .iri-label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--cortex-t-2xs);
    font-weight: 600;
    color: var(--cortex-text-2);
  }
  .iri-badges {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .iri-entropy {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .iri-note {
    margin: 0;
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .iri-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    padding-top: 2px;
  }
</style>
