<script lang="ts">
  /** The tools the harness ran after this call: arguments, result, outcome and time. */
  import BoundedText from "$lib/components/BoundedText.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null }
  const { call }: Props = $props();
  const TEXT = "text-[12px] text-[var(--cortex-text-2)]";
</script>

<div class="runs">
  {#each call.toolRuns as r, i (i)}
    <div class="run">
      <div class="top">
        <Badge tone="io" data>{r.name}</Badge>
        {#if r.replaced}<Badge tone="warn">replaced ({r.replaced})</Badge>{:else if r.ok === false}<Badge tone="bad">failed</Badge>{:else if r.ok === true}<Badge tone="ok">ok</Badge>{/if}
        {#if r.durationMs !== undefined}<span class="meta">{r.durationMs} ms</span>{/if}
      </div>
      {#if r.error}<p class="err">{r.error}</p>{/if}
      {#if r.argsText}<BoundedText text={r.argsText} preview={1000} maxHeight="8rem" class={TEXT} />{/if}
      {#if r.resultText}
        <BoundedText text={r.resultText} preview={1500} maxHeight="10rem" class={TEXT} />
        {#if r.resultTruncated}<p class="meta">The tracer clipped this result.</p>{/if}
      {/if}
    </div>
  {/each}
</div>

<style>
  .runs { display: grid; gap: 10px; min-width: 0; }
  .run { display: grid; gap: 4px; min-width: 0; }
  .top { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
  .meta { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .err { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-bad); overflow-wrap: anywhere; }
</style>
