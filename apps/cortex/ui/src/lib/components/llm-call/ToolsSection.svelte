<script lang="ts">
  /**
   * The tools the model was allowed to call (the schema names sent with the
   * call), what changed since the last comparable call, and the tool-surface
   * resolver's reasons. A tool missing here is a tool the model could not use.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import NotRecorded from "./NotRecorded.svelte";
  import ToolSchemaList from "./ToolSchemaList.svelte";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null }
  const { call, diff }: Props = $props();
  const names = $derived(call.toolSchemaNames);
  const surface = $derived(call.toolSurface);
  const hidden = $derived(surface ? surface.visible.filter((t) => !surface.callable.includes(t)) : []);
</script>

<div class="stack">
  {#if call.recorded?.toolSchemas && call.recorded.toolSchemas.tools.length > 0}
    <ToolSchemaList schemas={call.recorded.toolSchemas} />
  {:else if !names}
    <NotRecorded what="The tool list" />
  {:else if names.length === 0}
    <p class="meta">No tools were offered on this call.</p>
  {:else}
    <ul class="chips" aria-label="Tools offered to the model">
      {#each names as n (n)}<li><Badge tone="io" data>{n}</Badge></li>{/each}
    </ul>
  {/if}

  {#if diff && diff.toolsKnown && (diff.toolsAdded.length > 0 || diff.toolsRemoved.length > 0)}
    <p class="delta" data-testid="tools-delta">
      Since the last call:
      {#each diff.toolsAdded as t (t)}<Badge tone="ok" data>+ {t}</Badge>{/each}
      {#each diff.toolsRemoved as t (t)}<Badge tone="bad" data>- {t}</Badge>{/each}
    </p>
  {/if}

  {#if surface}
    <h5>Tool surface this iteration</h5>
    <p class="meta">{surface.visible.length} visible, {surface.callable.length} callable{hidden.length > 0 ? `; visible but not callable: ${hidden.join(", ")}` : ""}</p>
    {#if surface.reasons.length > 0}
      <dl class="reasons">
        {#each surface.reasons as r, i (i)}<dt><code>{r.tool}</code></dt><dd>{r.reason}</dd>{/each}
      </dl>
    {/if}
  {/if}
</div>

<style>
  .stack { display: grid; gap: 8px; min-width: 0; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 0; padding: 0; list-style: none; }
  .delta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .meta { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); overflow-wrap: anywhere; }
  h5 { margin: 4px 0 0; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .reasons { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 12px; margin: 0; font-size: var(--cortex-t-xs); }
  dt { color: var(--cortex-text-2); }
  dd { margin: 0; color: var(--cortex-text-3); overflow-wrap: anywhere; }
  code { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
</style>
