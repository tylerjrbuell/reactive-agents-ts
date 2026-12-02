<script lang="ts">
  /**
   * How the tool schema allocator spent its token budget on this call's loop: spent against
   * budget (an overrun is flagged: pinned tools never yield to the budget), a bar of how many
   * tools shipped full, compact or as an index line, and one bounded row per tool with the rule
   * that chose it and its wire tokens. Only rendered when the trace recorded an allocation.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import { formatContextTokens as formatTokens } from "@reactive-agents/ui-core";
  import type { CallInspection } from "$lib/llm-call-inspection.js";
  import type { ToolPresentation } from "$lib/tool-allocation.js";

  interface Props { call: CallInspection }
  const { call }: Props = $props();

  /** Rows shown before "Show more": enough to see the pinned and ranked tools of a 77-tool catalog. */
  const PAGE = 12;
  const alloc = $derived(call.toolSurface?.allocation);
  let all = $state(false);
  const rows = $derived(alloc ? (all ? alloc.rows : alloc.rows.slice(0, PAGE)) : []);
  const hiddenCount = $derived(alloc ? Math.max(0, alloc.rows.length - rows.length) : 0);
  const KINDS: readonly ToolPresentation[] = ["full", "compact", "index"];
  const total = $derived(alloc ? Math.max(1, alloc.rows.length) : 1);
  const tone = (p: ToolPresentation) => (p === "full" ? "accent" : p === "compact" ? "io" : "neutral");
</script>

{#if alloc}
  <div class="al" data-testid="allocation">
    <p class="top">
      <span class="spend">{formatTokens(alloc.spent)}{alloc.budget === undefined ? "" : ` / ${formatTokens(alloc.budget)}`} tokens</span>
      <Badge data>{alloc.mode}</Badge>
      {#if alloc.overrun > 0}<span data-testid="allocation-overrun"><Badge tone="warn">over by {alloc.overrun.toLocaleString()} (pinned tools never yield to the budget)</Badge></span>{/if}
    </p>
    <div class="mix" role="img" aria-label="{alloc.counts.full} full, {alloc.counts.compact} compact, {alloc.counts.index} index">
      {#each KINDS as k (k)}{#if alloc.counts[k] > 0}<span class="seg {k}" style:width="{(alloc.counts[k] / total) * 100}%"></span>{/if}{/each}
    </div>
    <p class="meta">{alloc.counts.full} full · {alloc.counts.compact} compact · {alloc.counts.index} index</p>
    <ul>
      {#each rows as r (r.tool)}
        <li>
          <Badge tone={tone(r.presentation)}>{r.presentation}</Badge>
          <code class="nm">{r.tool}</code>
          <span class="why">{r.reason}</span>
          <span class="tk">{r.presentation === "index" ? "index line" : `${r.tokens.toLocaleString()} tok`}</span>
        </li>
      {/each}
    </ul>
    {#if hiddenCount > 0}
      <button type="button" class="more" onclick={() => (all = true)}>Show {hiddenCount} more</button>
    {:else if all && alloc.rows.length > PAGE}
      <button type="button" class="more" onclick={() => (all = false)}>Show fewer</button>
    {/if}
  </div>
{/if}

<style>
  .al { display: grid; gap: 6px; min-width: 0; }
  .top { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
  .spend { font-family: var(--cortex-font-data); font-size: var(--cortex-t-sm); color: var(--cortex-text); }
  .meta { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .mix { display: flex; height: 6px; border-radius: 3px; overflow: hidden; background: var(--cortex-surface-3); }
  .seg { display: block; height: 100%; }
  .seg.full { background: var(--cortex-accent); }
  .seg.compact { background: var(--cortex-text-3); }
  .seg.index { background: rgb(var(--cortex-text-3-rgb) / 0.3); }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 2px; }
  li { display: grid; grid-template-columns: max-content minmax(0, 1fr) max-content max-content; align-items: center; gap: 8px; padding: 2px 4px; font-size: var(--cortex-t-xs); }
  .nm { justify-self: start; background: none; padding: 0; border: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text); overflow-wrap: anywhere; }
  .why { color: var(--cortex-text-3); }
  .tk { font-family: var(--cortex-font-data); color: var(--cortex-text-2); }
  .more { justify-self: start; background: none; border: 0; padding: 2px 4px; color: var(--cortex-accent); font-size: var(--cortex-t-xs); cursor: pointer; border-radius: 6px; }
  .more:hover { background: var(--cortex-surface-2); }
  .more:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  @media (max-width: 420px) { li { grid-template-columns: max-content minmax(0, 1fr) max-content; } .why { display: none; } }
</style>
