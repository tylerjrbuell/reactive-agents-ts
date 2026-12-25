<script lang="ts">
  /**
   * The run inspector (Bench spec section 8): a 420px tab list beside the
   * trace at ≥1360px, stacked under it below that. Tabs come from
   * `inspectorTabsOf` (Summary, Receipt, Safety, Judgments, Tool surface, Decisions, Signal,
   * Context, Memory, Messages, Events; no Chat tab). It replaces the old resizable bottom panel.
   */
  import Tabs from "$lib/components/kit/Tabs.svelte";
  import RunOverview from "$lib/components/RunOverview.svelte";
  import RunConfigSnapshot from "$lib/components/RunConfigSnapshot.svelte";
  import DebriefPanel from "$lib/components/DebriefPanel.svelte";
  import { TRACE_ONLY_COST_NOTE } from "$lib/stores/trace-only-run.js";
  import RunCostByPurpose from "$lib/components/costs/RunCostByPurpose.svelte";
  import DecisionLog from "$lib/components/DecisionLog.svelte";
  import SignalMonitor from "$lib/components/SignalMonitor.svelte";
  import { ContextGauge } from "@reactive-agents/svelte/components";
  import ContextWindowPanel from "$lib/components/context/ContextWindowPanel.svelte";
  import type { TimelineGroup } from "$lib/stores/timeline-store.js";
  import MemoryPanel from "$lib/components/MemoryPanel.svelte";
  import ContextSources from "$lib/components/ContextSources.svelte";
  import { runSkillsFromLive } from "$lib/skill-row.js";
  import { runRecallFromLive } from "$lib/context-sources.js";
  import { runClaimsFilteredFromLive } from "$lib/memory-claims-filtered.js";
  import MessagesPanel from "$lib/components/MessagesPanel.svelte";
  import RawEventLog from "$lib/components/RawEventLog.svelte";
  import RunSafety from "./RunSafety.svelte";
  import RunJudgments from "./RunJudgments.svelte";
  import RunToolSurface from "./RunToolSurface.svelte";
  import RunReceipt from "./RunReceipt.svelte";
  import RunAssessmentCard from "./RunAssessmentCard.svelte";
  import { receiptReloadKey } from "$lib/run-receipt.js";
  import { foldApprovalJudgments, foldToolSurface, type JudgmentLedger, type SafetyEntry } from "@reactive-agents/ui-core";
  import { tabPanelId, tabId } from "$lib/tablist.js";
  import { inspectorTabsOf, type InspectorTabId } from "$lib/run-view.js";
  import type { RunStatus, RunVitals } from "$lib/stores/run-store.js";
  import type { SignalData } from "$lib/stores/signal-store.js";

  interface PanelEvent {
    readonly type: string;
    readonly payload: Record<string, unknown>;
    readonly ts: number;
  }

  interface Props {
    tab: InspectorTabId;
    runId: string;
    agentId: string;
    status: RunStatus;
    /** The run exists only as a trace file: there is no cost record to fetch. */
    traceOnly?: boolean;
    vitals: RunVitals;
    signal: SignalData;
    entropy: readonly number[];
    debrief: unknown;
    launchParams: Record<string, unknown> | null;
    events: PanelEvent[];
    /** The run's event timeline: the Context tab's "where the window went" reads the model calls from it. */
    timeline: readonly TimelineGroup[];
    /** The model's context window in tokens, when the framework reported it. */
    contextWindow?: number | undefined;
    /** Open the LLM call inspector on this call (the Context tab's "Inspect call"). */
    onInspectCall: (call: { readonly id: number; readonly iteration: number }) => void;
    messageCount: number;
    strategyLabel: (id: string) => string;
    onSelectIteration: (n: number) => void;
    /** Safety lane entries (ui-core `safetyEntriesOf`) and how many fired (`safetySummaryOf`). */
    safety: readonly SafetyEntry[];
    safetyCount: number;
    /** The run's judgment ledger (ui-core `foldJudgments`): the Judgments tab. */
    judgments: JudgmentLedger;
    /** Loops with a trace row, and how to open one (a Safety entry's loop link). */
    traceLoops: ReadonlySet<number>;
    onSelectLoop: (loop: number) => void;
  }
  let {
    tab = $bindable(),
    runId,
    agentId,
    status,
    traceOnly = false,
    vitals,
    signal,
    entropy,
    debrief,
    launchParams,
    events,
    timeline,
    contextWindow,
    onInspectCall,
    messageCount,
    strategyLabel,
    onSelectIteration,
    safety,
    safetyCount,
    judgments,
    traceLoops,
    onSelectLoop,
  }: Props = $props();

  const ID = "run-insp";
  /** What the approval judge decided about the run's tool calls, listed first in the Judgments tab. */
  const approvalJudgments = $derived(foldApprovalJudgments(events));
  /** The tools the model could call, and why each other tool is out: the Tool surface tab. */
  const toolSurface = $derived(foldToolSurface(events));
  const tabs = $derived(
    inspectorTabsOf({
      messages: messageCount,
      events: events.length,
      safety: safetyCount,
      judgments: judgments.rows.length + approvalJudgments.length,
      surface: toolSurface?.counts.callable ?? 0,
    }),
  );
  /** The Tabs kit reports a plain string id; the list above is the only source of ids. */
  function onchange(id: string) {
    const next = tabs.find((t) => t.id === id);
    if (next) tab = next.id;
  }
</script>

<aside class="insp" aria-label="Run inspector">
  <Tabs items={tabs} value={tab} label="Run inspector" idBase={ID} {onchange} class="insp-tabs" />
  <div class="content" role="tabpanel" id={tabPanelId(ID, tab)} aria-labelledby={tabId(ID, tab)}>
    {#if tab === "summary"}
      <RunOverview {vitals} {status} {signal} {entropy} {strategyLabel} {launchParams} />
      {#if traceOnly}
        <p class="trace-only-note">{TRACE_ONLY_COST_NOTE}</p>
      {:else}
        <RunCostByPurpose {runId} {status} />
      {/if}
      <DebriefPanel {debrief} {status} {runId} {launchParams} />
      <RunConfigSnapshot {launchParams} />
    {:else if tab === "receipt"}
      <RunReceipt {runId} reloadKey={receiptReloadKey(status, events)} />
    {:else if tab === "safety"}
      <RunSafety entries={safety} loops={traceLoops} {onSelectLoop} />
    {:else if tab === "judgments"}
      <RunJudgments ledger={judgments} approvals={approvalJudgments} />
    {:else if tab === "surface"}
      <RunToolSurface view={toolSurface} />
    {:else if tab === "decisions"}
      <DecisionLog {events} />
    {:else if tab === "signal"}
      <SignalMonitor data={signal} onselectIteration={onSelectIteration} />
    {:else if tab === "context"}
      <RunAssessmentCard {runId} reloadKey={receiptReloadKey(status, events)} compact={true} />
      <ContextWindowPanel {timeline} window={contextWindow} live={status === "live"} loading={status === "loading"} onInspect={onInspectCall} />
      <ContextSources skills={runSkillsFromLive(events)} recall={runRecallFromLive(events)} claimsFiltered={runClaimsFilteredFromLive(events)} {agentId} {runId} settledKey={status === "live" ? "" : status} />
      <ContextGauge {events} />
    {:else if tab === "memory"}
      <MemoryPanel {events} {agentId} {runId} />
    {:else if tab === "messages"}
      <MessagesPanel {runId} />
    {:else}
      <RawEventLog {events} />
    {/if}
  </div>
</aside>

<style>
  /* Both grids name their column `minmax(0, 1fr)`: an implicit `auto` track grows to its widest nowrap child (a long tool name, a cost row) and pushes the panel past its edge. */
  .insp { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); min-height: 0; background: var(--cortex-surface-1); }
  /* Eight tabs do not fit 420px on one row: they wrap, so every tab stays visible (arrow keys still move through all). */
  .insp :global(.insp-tabs) { flex-wrap: wrap; column-gap: 14px; row-gap: 0; padding: 0 16px; overflow: visible; }
  .trace-only-note { margin: 0; font-size: 12px; color: var(--cortex-text-2); }
  .content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-content: start; min-height: 0; overflow-y: auto; padding: 16px; }
</style>
