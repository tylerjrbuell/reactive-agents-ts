<script lang="ts">
  /**
   * The run trace (Bench spec section 8, `run.html`): a panel with Loops (one
   * row per kernel loop, then the final answer) and Timeline (every event,
   * filterable by category) tabs. Used by the run view and the chat trace
   * drawer; in a height-bounded parent its body scrolls. The panel is a size
   * container (`trace`): rows and header reflow on its own width, so it reads
   * the same in the ~340px Inspector as in the run view's column.
   */
  import type { CortexTraceFrame } from "../stores/trace-store.js";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import Tabs from "$lib/components/kit/Tabs.svelte";
  import TimelineRow from "./TimelineRow.svelte";
  import TraceFrameCard from "./TraceFrameCard.svelte";
  import TimelineFilterChips from "./TimelineFilterChips.svelte";
  import LlmCallDrawer from "./llm-call/LlmCallDrawer.svelte";
  import { VirtualList } from "@reactive-agents/svelte/components";
  import { flattenTimeline } from "$lib/timeline-items.js";
  import { loopCallIds } from "$lib/llm-call-inspection.js";
  import { DEFAULT_VISIBLE, filterRows, countByCategory, type TimelineCategory } from "../stores/timeline-filter.js";
  import type { TimelineGroup } from "../stores/timeline-store.js";
  import { tabId, tabPanelId } from "$lib/tablist.js";
  import { untrack } from "svelte";
  import type { SafetyLoopMark } from "@reactive-agents/ui-core";
  import { canForkFrom, iterationOfCheckpoint, type ForkPoints } from "$lib/rerun-lineage.js";

  interface Props {
    frame: CortexTraceFrame | null;
    frames?: CortexTraceFrame[];
    status?: string;
    /** Live streaming text from TextDelta events, shown above the rows while live. */
    streamText?: string;
    /** Event-timeline groups (one per kernel loop) for the Timeline tab. */
    timeline?: TimelineGroup[];
    /** Fill a height-bounded parent and scroll the rows inside (the chat trace drawer); otherwise grow with the rows. */
    bounded?: boolean;
    /** Open the final-answer row the first time it appears (default true). */
    autoOpenFinal?: boolean;
    /** Inside another surface (the Inspector's run block): no border, radius or fill of its own. */
    embedded?: boolean;
    /** Open and scroll to this loop's row (a new object each request, so the same loop can be focused again). */
    focus?: { readonly loop: number } | null;
    /** Safety marks by loop (ui-core `safetySummaryOf(...).byLoop`): a badge on each loop row where something stepped in. */
    safetyMarks?: ReadonlyMap<number, SafetyLoopMark>;
    /** Open the LLM call inspector on this loop's call (a new object each request, like `focus`). */
    inspect?: { readonly loop: number; /** Open this exact call instead of the loop's first. */ readonly callId?: number } | null;
    /** The model's context window in tokens, when known: the inspector's Context window section divides by it. */
    contextWindow?: number | undefined;
    /** Fork points of a finished run (`GET /api/runs/:id/lineage`) and what "Fork from here" does; absent where a fork is not offered. */
    forkPoints?: ForkPoints | undefined;
    onFork?: ((iteration: number) => void) | undefined;
  }

  // Default `[]` alone is inferred as `never[]` and breaks element typing in `{#each}`.
  // Bind prop `frames` → `traceRows` so markup does not resolve `frames` to `Window.frames` (breaks types).
  let {
    frame,
    frames: traceRows = [] as CortexTraceFrame[],
    status = "live",
    streamText = "",
    timeline = [] as TimelineGroup[],
    bounded = false,
    autoOpenFinal = true,
    embedded = false,
    focus = null,
    safetyMarks,
    inspect = null,
    contextWindow,
    forkPoints,
    onFork,
  }: Props = $props();

  // ── LLM call inspector (one drawer for the run view and the chat trace) ──
  let inspecting = $state<number | null>(null);
  const loopCalls = $derived(loopCallIds(timeline));
  $effect(() => {
    if (!inspect) return;
    const id = inspect.callId ?? untrack(() => loopCalls.get(inspect.loop));
    if (id !== undefined) inspecting = id;
  });

  let panelEl = $state<HTMLElement | null>(null);

  const uid = $props.id();
  const ID = `${uid}-trace`;

  // ── Timeline state ───────────────────────────────────────────────────────
  let active = $state<Set<TimelineCategory>>(new Set(DEFAULT_VISIBLE));
  let expandedTimeline = $state<string[]>([]);
  let view = $state<"loops" | "timeline">("loops");
  const allRows = $derived(timeline.flatMap((g) => g.rows));
  const counts = $derived(countByCategory(allRows));
  const visibleGroups = $derived(
    timeline.map((g) => ({ iteration: g.iteration, rows: filterRows(g.rows, active) })).filter((g) => g.rows.length > 0),
  );
  const timelineItems = $derived(flattenTimeline(visibleGroups));
  const expandedTimelineSet = $derived(new Set(expandedTimeline));
  function toggleCat(c: TimelineCategory) {
    const next = new Set(active);
    if (next.has(c)) next.delete(c);
    else next.add(c);
    active = next;
  }
  function toggleTimelineRow(id: string) {
    expandedTimeline = expandedTimeline.includes(id) ? expandedTimeline.filter((x) => x !== id) : [...expandedTimeline, id];
  }

  // Svelte 5: use array reassignment for reactivity (Set mutation doesn't trigger)
  let expandedRows = $state<number[]>([]);
  function toggleRow(idx: number) {
    expandedRows = expandedRows.includes(idx) ? expandedRows.filter((i) => i !== idx) : [...expandedRows, idx];
  }

  /** True when every trace row is expanded. */
  const fullyExpanded = $derived(traceRows.length > 0 && traceRows.every((_, i) => expandedRows.includes(i)));

  // The final answer row opens itself once, the first time it appears (the thing you came for).
  let finalAutoOpened = $state(false);
  $effect(() => {
    if (finalAutoOpened || !autoOpenFinal) return;
    const idx = traceRows.findIndex((r) => r.kind === "final");
    if (idx >= 0) {
      expandedRows = [...expandedRows, idx];
      finalAutoOpened = true;
    }
  });

  // A focus request (the run view's "Why it ended" step links): show Loops, open the row, bring it into view.
  $effect(() => {
    if (!focus) return;
    const loop = focus.loop;
    // Only a new request re-runs this: rows and expansion are read untracked, so toggling a row never scrolls.
    untrack(() => {
      const idx = traceRows.findIndex((r) => r.kind !== "final" && r.iteration === loop);
      if (idx < 0) return;
      view = "loops";
      if (!expandedRows.includes(idx)) expandedRows = [...expandedRows, idx];
    });
    queueMicrotask(() => {
      const reduce = typeof matchMedia === "function" && (matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.motion === "reduce");
      panelEl?.querySelector(`[data-loop="${loop}"]`)?.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
    });
  });

  const tabs = $derived([
    { id: "loops", label: "Iterations", count: traceRows.filter((r) => r.kind !== "final").length },
    { id: "timeline", label: "Timeline", count: allRows.length },
  ]);
</script>

<section class="trace" class:bounded class:embedded aria-label="Trace" bind:this={panelEl}>
  <header class="th">
    <h2>Trace</h2>
    <span class="hint">{view === "loops" ? "one row per recorded iteration" : "every event, by iteration"}</span>
    <div class="tools">
      {#if view === "loops" && traceRows.length > 0}
        <IconButton
          icon={fullyExpanded ? "compress" : "steps"}
          label={fullyExpanded ? "Collapse every iteration" : "Expand every iteration"}
          size="sm"
          pressed={fullyExpanded}
          onclick={() => (expandedRows = fullyExpanded ? [] : traceRows.map((_, i) => i))}
        />
      {/if}
      <Tabs items={tabs} value={view} label="Trace view" idBase={ID} onchange={(id) => (view = id === "timeline" ? "timeline" : "loops")} class="tabs" />
    </div>
  </header>

  {#if status === "live" && streamText}
    <div class="stream rail rail-live" aria-live="polite">
      <span class="sl">Streaming</span>
      <p>{streamText.length > 4000 ? `…${streamText.slice(-4000)}` : streamText}</p>
    </div>
  {/if}

  {#if view === "timeline"}
    <TimelineFilterChips {active} {counts} onToggle={toggleCat} />
  {/if}

  <div class="body" role="tabpanel" id={tabPanelId(ID, view)} aria-labelledby={tabId(ID, view)}>
    {#if view === "timeline"}
      <VirtualList items={timelineItems} label="Trace events" estimate={28}>
        {#snippet item(it)}
          {#if it.kind === "head"}
            <div class="loop-h">Iteration {it.iteration}</div>
          {:else}
            {@const r = it.row}
            <TimelineRow row={r} expanded={expandedTimelineSet.has(r.id)} onToggle={() => toggleTimelineRow(r.id)} onInspect={(seq) => (inspecting = seq)} onInspectLoop={r.harness && loopCalls.has(r.harness.loop) ? (l) => (inspecting = loopCalls.get(l) ?? null) : undefined} />
          {/if}
        {/snippet}
      </VirtualList>
      {#if visibleGroups.length === 0}
        <p class="empty">No events match the active filters.</p>
      {/if}
    {:else if traceRows.length === 0}
      {@const emptyForkIter = forkPoints?.available ? iterationOfCheckpoint(forkPoints.latestIteration) : undefined}
      <div class="empty-wrap">
        <p class="empty">{status === "loading" ? "Loading the run…" : status === "live" ? "Iterations appear here as the agent runs." : "This run recorded no iterations."}</p>
        {#if onFork && emptyForkIter !== undefined && canForkFrom(forkPoints, emptyForkIter)}
          <div class="empty-fork">
            <Button size="sm" icon="steps" onclick={() => onFork(emptyForkIter)} title="Start a new run from this run's saved state">Fork from here</Button>
          </div>
        {/if}
      </div>
    {:else}
      {#each traceRows as f, idx (idx)}
        <TraceFrameCard
          frame={f}
          expanded={expandedRows.includes(idx)}
          selected={frame?.iteration === f.iteration && frame?.kind === f.kind}
          safety={f.kind === "final" ? undefined : safetyMarks?.get(f.iteration)}
          onToggle={() => toggleRow(idx)}
          onInspect={loopCalls.has(f.iteration) ? () => (inspecting = loopCalls.get(f.iteration) ?? null) : undefined}
          onFork={onFork && f.kind !== "final" && canForkFrom(forkPoints, f.iteration) ? () => onFork(f.iteration) : undefined}
        />
      {/each}
    {/if}
  </div>
</section>

<LlmCallDrawer {timeline} openId={inspecting} loading={status === "loading"} onselect={(id) => (inspecting = id)} onclose={() => (inspecting = null)} {contextWindow} />

<style>
  .trace {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-panel);
    background: var(--cortex-surface-1);
    color: var(--cortex-text);
    container: trace / inline-size;
  }
  .trace.embedded { border: 0; border-radius: 0; background: transparent; }
  .trace.bounded { height: 100%; }
  .th { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 4px 16px 0; border-bottom: 1px solid var(--cortex-line); }
  h2 { margin: 0; padding: 10px 0; font-size: var(--cortex-t-sm); font-weight: 600; }
  .hint { min-width: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .tools { display: flex; align-items: center; gap: 8px; margin-left: auto; }
  .tools :global(.tabs) { border-bottom: 0; gap: 12px; overflow: visible; }
  /* Narrow (the Inspector): the hint goes, the header keeps Trace, expand-all and the tabs on one line. */
  @container trace (max-width: 30rem) {
    .th { padding: 0 12px; gap: 4px 8px; }
    .hint { display: none; }
    .tools { gap: 4px; }
    .stream { margin: 8px 12px 0; }
    .loop-h { padding: 6px 12px; }
  }
  .stream { margin: 10px 16px 0; padding: 8px 12px 8px 16px; border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); }
  .sl { font-size: var(--cortex-t-xs); color: var(--cortex-accent); }
  .stream p { margin: 4px 0 0; max-height: 8rem; overflow-y: auto; font-size: var(--cortex-t-sm); line-height: var(--cortex-lh-ui); color: var(--cortex-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
  /* Unbounded: the rows set the height (the page scrolls). Bounded: they scroll inside. */
  .body { flex: none; }
  .bounded .body { flex: 1; min-height: 0; overflow-y: auto; }
  /* A loop header is its own list item (the list is windowed), so it scrolls with the rows rather than sticking. */
  .loop-h {
    padding: 6px 16px;
    border-bottom: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
  }
  .empty-wrap { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 24px 16px; }
  .empty-wrap .empty { padding: 0; }
  .empty { margin: 0; padding: 24px 16px; text-align: center; font-size: var(--cortex-t-sm); color: var(--cortex-text-3); }
</style>
