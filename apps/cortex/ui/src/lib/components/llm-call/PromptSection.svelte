<script lang="ts">
  /** The system prompt the model was given, bounded with expand and copy, and the lines that changed since the last comparable call. */
  import BoundedText from "$lib/components/BoundedText.svelte";
  import NotRecorded from "./NotRecorded.svelte";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null }
  const { call, diff }: Props = $props();
  const sp = $derived(diff?.systemPrompt);
  const LINES = 40;
</script>

{#if call.systemPrompt === undefined}
  <NotRecorded what="The system prompt" />
{:else}
  <div class="stack">
    {#if sp?.status === "changed"}
      <div class="diff" data-testid="prompt-diff">
        <h5>Changed since the last call</h5>
        {#each sp.added.slice(0, LINES) as l, i (i)}<p class="ln add"><span aria-hidden="true">+</span> {l || " "}</p>{/each}
        {#each sp.removed.slice(0, LINES) as l, i (i)}<p class="ln rem"><span aria-hidden="true">-</span> {l || " "}</p>{/each}
        {#if sp.added.length > LINES || sp.removed.length > LINES}<p class="meta">More changed lines than shown; the full prompt is below.</p>{/if}
      </div>
    {:else if sp?.status === "unchanged"}
      <p class="meta">Same as the last call.</p>
    {:else if sp?.status === "unknown"}
      <p class="meta">The last call's prompt was not recorded, so there is nothing to compare.</p>
    {/if}
    {#if call.systemPromptTruncated}<p class="meta">The tracer clipped this prompt.</p>{/if}
    <BoundedText text={call.systemPrompt} preview={2000} maxHeight="18rem" class="text-[12px] text-[var(--cortex-text-2)]" />
  </div>
{/if}

<style>
  .stack { display: grid; gap: 8px; min-width: 0; }
  .meta { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  h5 { margin: 0 0 4px; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .diff { display: grid; gap: 1px; padding: 8px 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); }
  .ln { margin: 0; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
  .add { color: var(--cortex-ok); }
  .rem { color: var(--cortex-bad); }
</style>
