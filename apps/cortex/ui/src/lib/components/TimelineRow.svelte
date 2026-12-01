<!-- apps/cortex/ui/src/lib/components/TimelineRow.svelte -->
<script lang="ts">
  /**
   * One row of the trace Timeline tab: a category dot (agent violet, tools
   * cyan, control amber), the event title, the cache hit of an LLM exchange
   * and its sequence number. Expands to the reasoning parts or the trace JSON.
   */
  import type { TimelineRow } from "../stores/timeline-filter.js";
  import BoundedText from "$lib/components/BoundedText.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import { controlDetailLines } from "$lib/run-control-events.js";
  interface Props {
    row: TimelineRow;
    expanded: boolean;
    onToggle: () => void;
    /** Open the LLM call inspector on this row's call (llm-exchange rows only). */
    onInspect?: (seq: number) => void;
    /** Open the LLM call of a harness row's loop (passed only when that loop has a recorded call). */
    onInspectLoop?: (loop: number) => void;
  }
  let { row, expanded, onToggle, onInspect, onInspectLoop }: Props = $props();
  const SEVERITY: Record<string, string> = { info: "Passed", warn: "Steered the run", bad: "Ended or damaged the run" };
  let showRaw = $state(false);

  // llm-exchange cache hit ratio for the collapsed badge (real cost signal).
  const cache = $derived.by(() => {
    if (row.trace?.kind !== "llm-exchange") return null;
    const r = (row.trace as { response?: { cacheReadTokensIn?: number; tokensIn?: number } }).response;
    if (!r?.cacheReadTokensIn || !r.tokensIn) return null;
    return Math.round((r.cacheReadTokensIn / r.tokensIn) * 100);
  });
</script>

<button type="button" class="row" data-sev={row.harness?.severity} data-testid={row.harness ? "harness-row" : undefined} aria-expanded={expanded} onclick={onToggle}>
  <span class="dot" data-cat={row.category} aria-hidden="true"></span>
  <span class="t">{row.title}</span>
  {#if cache !== null}<span class="m">cache {cache}%</span>{/if}
  <span class="m">#{row.seq}</span>
</button>

{#if expanded}
  <div class="detail">
    {#if row.reasoning}
      {#each [
        ["Thought", row.reasoning.thought],
        ["Action", row.reasoning.action],
        ["Observation", row.reasoning.observation],
        ["Raw response", row.reasoning.rawResponse],
      ] as [label, value] (label)}
        {#if value}
          <div>
            <h4>{label}</h4>
            <BoundedText text={value} preview={2000} maxHeight="14rem" />
          </div>
        {/if}
      {/each}
      {#if row.reasoning.messages}<span class="m">{row.reasoning.messages.length} messages</span>{/if}
    {:else if row.control}
      <!-- A run-control event: when it was asked, when the run honoured it, and how long that took. -->
      {#each controlDetailLines(row.control) as line (line)}<span class="m" data-testid="control-line">{line}</span>{/each}
      {#if row.control.unapplied}<p class="why">The run ended before this was applied.</p>{/if}
    {:else if row.harness}
      <!-- A harness step: the one-line reason, how much it mattered, a way to the call it happened in, then the raw event. -->
      <p class="why">{row.harness.reason}</p>
      <div class="call">
        <span class="m">{SEVERITY[row.harness.severity]}{row.harness.relatedToolName ? ` · ${row.harness.relatedToolName}` : ""} · loop {row.harness.loop}</span>
        {#if onInspectLoop}<Button size="sm" icon="eye" onclick={() => onInspectLoop(row.harness!.loop)}>Inspect call</Button>{/if}
        {#if row.trace}<button type="button" class="rawbtn" onclick={() => (showRaw = !showRaw)} aria-expanded={showRaw}>{showRaw ? "Hide" : "Show"} raw event</button>{/if}
      </div>
      {#if showRaw && row.trace}<BoundedText text={JSON.stringify(row.trace, null, 2)} preview={3000} maxHeight="16rem" />{/if}
    {:else if row.trace?.kind === "llm-exchange"}
      <!-- An LLM call opens the inspector (prompt, tools, signals, diff) instead of dumping raw JSON. -->
      <div class="call">
        {#if onInspect}<Button size="sm" icon="eye" onclick={() => onInspect(row.seq)}>Inspect call</Button>{/if}
        <button type="button" class="rawbtn" onclick={() => (showRaw = !showRaw)} aria-expanded={showRaw}>{showRaw ? "Hide" : "Show"} raw event</button>
      </div>
      {#if showRaw}<BoundedText text={JSON.stringify(row.trace, null, 2)} preview={3000} maxHeight="16rem" />{/if}
    {:else if row.trace}
      <BoundedText text={JSON.stringify(row.trace, null, 2)} preview={3000} maxHeight="16rem" />
    {/if}
  </div>
{/if}

<style>
  .row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 16px; border: 0; background: none; color: var(--cortex-text); font: inherit; text-align: left; cursor: pointer; }
  .row:hover { background: var(--cortex-surface-2); }
  .row:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: -2px; }
  .dot { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--cortex-text-3); }
  .dot[data-cat="reasoning"], .dot[data-cat="llm"] { background: var(--cortex-accent); }
  .dot[data-cat="tool"] { background: var(--cortex-io); }
  .dot[data-cat="control"] { background: var(--cortex-warn); }
  /* Harness rows: the control look plus a severity accent (edge and dot); the text keeps full contrast. */
  .row[data-sev] { box-shadow: inset 2px 0 0 var(--cortex-warn); }
  .row[data-sev="bad"] { box-shadow: inset 2px 0 0 var(--cortex-bad); }
  .row[data-sev="info"] { box-shadow: inset 2px 0 0 var(--cortex-line); }
  .dot[data-cat="harness"] { background: var(--cortex-warn); }
  .row[data-sev="bad"] .dot { background: var(--cortex-bad); }
  .row[data-sev="info"] .dot { background: var(--cortex-text-3); }
  .why { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow-wrap: anywhere; }
  .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .m { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .detail { display: grid; gap: 8px; margin: 0 16px 8px 30px; padding-left: 10px; border-left: 1px solid var(--cortex-line); }
  .call { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .rawbtn { padding: 0; border: 0; background: none; color: var(--cortex-text-3); font: inherit; font-size: var(--cortex-t-xs); cursor: pointer; text-decoration: underline; }
  .rawbtn:hover { color: var(--cortex-text-2); }
  .rawbtn:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  h4 { margin: 0 0 2px; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
</style>
