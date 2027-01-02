<script lang="ts">
  /**
   * Compact C5 RunAssessment summary card for `/run/[runId]` & unified Inspector
   * (Receipt & Context tabs). Backed by `GET /api/runs/:runId/assessment` which
   * delegates directly to `@reactive-agents/core`'s `deriveRunAssessment`.
   *
   * Honest-claims law: legacy or unassessed runs show `"Not evaluated"` and
   * absent metrics show `"Not recorded"` (zero fabricated scores).
   */
  import { untrack } from "svelte";
  import {
    assessmentBadgeView,
    fetchRunAssessment,
    formatOptionalMetric,
    verificationBadgeView,
    type RunAssessmentResult,
  } from "$lib/run-assessment.js";
  import { formatTierProfileLabel } from "$lib/bot-policy.js";
  import { storedReceiptOf } from "$lib/answer-flag.js";
  import { shouldFetchRunReceipt } from "$lib/run-receipt.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    runId: string;
    reloadKey?: string;
    compact?: boolean;
  }

  let { runId, reloadKey = "", compact = false }: Props = $props();

  let result = $state<RunAssessmentResult | null>(null);
  let loading = $state(true);
  let receipt = $state<Record<string, unknown> | null>(null);

  $effect(() => {
    void reloadKey;
    const id = runId;
    let stale = false;
    receipt = null;
    if (!shouldFetchRunReceipt(id, reloadKey || undefined)) return;
    // Without a receipt the badge keeps the assessment's own verdict.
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
    void reloadKey;
    const id = runId;
    const ctrl = new AbortController();
    untrack(() => {
      loading = true;
      void fetchRunAssessment(id, undefined, fetch, ctrl.signal)
        .then((res) => {
          if (!ctrl.signal.aborted) result = res;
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

  const badge = $derived(assessmentBadgeView(result, receipt));
  const verification = $derived(verificationBadgeView(result?.verificationStatus));
  const a = $derived(result?.assessment ?? null);
  const toolSummary = $derived.by(() => {
    if (!a || (a.toolCalls.ok === null && a.toolCalls.failed === null)) return "Not recorded";
    const ok = a.toolCalls.ok ?? 0;
    const failed = a.toolCalls.failed ?? 0;
    return failed > 0 ? `${ok} ok · ${failed} failed` : `${ok} ok`;
  });
  const deliverablesSummary = $derived.by(() => {
    if (!a || (a.deliverables.produced === null && a.deliverables.missing === null)) return "Not recorded";
    const p = a.deliverables.produced ?? 0;
    const m = a.deliverables.missing ?? 0;
    return m > 0 ? `${p} produced · ${m} missing` : `${p} produced`;
  });
</script>

<section class="ra-card" class:compact aria-label="Run assessment" data-testid="run-assessment-card">
  <header class="ra-head">
    <span class="ra-title">
      <Icon name="checklist" size="sm" />
      <span>Run assessment</span>
    </span>
    <div class="ra-badges">
      {#if loading && result === null}
        <Badge tone="neutral">Loading…</Badge>
      {:else}
        <span data-testid="run-assessment-badge"><Badge tone={badge.tone}>{badge.label}</Badge></span>
        {#if result?.verificationStatus}
          <span data-testid="run-verification-badge"><Badge tone={verification.tone}>{verification.label}</Badge></span>
        {/if}
        {#if result?.evaluated && a}
          <Badge tone="neutral" data>{a.completeness}</Badge>
        {/if}
      {/if}
    </div>
  </header>

  {#if !loading && (!result || !result.evaluated)}
    <p class="ra-empty" data-testid="run-assessment-not-evaluated">
      Not evaluated — this run has no recorded assessment facts or receipt yet.
    </p>
  {:else if result?.evaluated && a && !compact}
    <dl class="ra-grid">
      <div>
        <dt>Tool calls</dt>
        <dd class="mono">{toolSummary}</dd>
      </div>
      <div>
        <dt>Deliverables</dt>
        <dd class="mono">{deliverablesSummary}</dd>
      </div>
      <div>
        <dt>Iterations</dt>
        <dd class="mono">{formatOptionalMetric(a.iterations)}</dd>
      </div>
      <div>
        <dt>Billed tokens</dt>
        <dd class="mono">{formatOptionalMetric(a.efficiency.totalBilledTokens)}</dd>
      </div>
      {#if result.tierProfile}
        <div>
          <dt>Tier profile</dt>
          <dd class="mono">{formatTierProfileLabel(result.tierProfile)}</dd>
        </div>
      {/if}
      {#if a.efficiency.estimatedCostUsd !== null}
        <div>
          <dt>Est. cost</dt>
          <dd class="mono">${a.efficiency.estimatedCostUsd.toFixed(4)}</dd>
        </div>
      {/if}
    </dl>
  {/if}
</section>

<style>
  .ra-card {
    display: flex; flex-direction: column; gap: 10px;
    padding: 12px; border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2);
  }
  .ra-card.compact { padding: 10px 12px; gap: 6px; }
  .ra-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .ra-title {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text);
  }
  .ra-badges { display: inline-flex; align-items: center; gap: 6px; }
  .ra-empty { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); line-height: 1.45; }
  .ra-grid {
    margin: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px;
  }
  .ra-grid div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .ra-grid dt { font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .ra-grid dd { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text); overflow-wrap: anywhere; }
  .mono { font-family: var(--cortex-font-data); font-variant-numeric: tabular-nums; }
</style>
