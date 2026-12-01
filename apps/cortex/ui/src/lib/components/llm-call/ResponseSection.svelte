<script lang="ts">
  /** What the model answered: text, the tool calls it asked for, why it stopped, a provider error, its reasoning preview. */
  import BoundedText from "$lib/components/BoundedText.svelte";
  import Badge from "$lib/components/kit/Badge.svelte";
  import NotRecorded from "./NotRecorded.svelte";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null }
  const { call }: Props = $props();
  const r = $derived(call.response);
  const TEXT = "text-[12px] text-[var(--cortex-text-2)]";
</script>

{#if !r}
  <NotRecorded what="The response" />
{:else}
  <div class="stack">
    {#if r.error}
      <p class="err" role="alert"><Badge tone="bad">{r.error.class}</Badge> {r.error.message}</p>
    {/if}
    {#if r.stopReason}<p class="meta">Stopped: <code>{r.stopReason}</code></p>{/if}
    {#if r.content}
      <BoundedText text={r.content} preview={3000} maxHeight="14rem" class={TEXT} />
      {#if r.truncated}<p class="meta">The tracer clipped this response.</p>{/if}
    {:else if !r.error}
      <p class="meta">The model returned no text.</p>
    {/if}
    {#if r.toolCalls.length > 0}
      <h5>Tool calls it asked for</h5>
      {#each r.toolCalls as tc, i (i)}
        <div class="tc">
          <Badge tone="io" data>{tc.name}</Badge>
          {#if tc.argsText}<BoundedText text={tc.argsText} preview={1500} maxHeight="10rem" class={TEXT} />{/if}
        </div>
      {/each}
    {/if}
    {#if r.thinkingPreview}
      <h5>Reasoning preview{r.thinkingChars ? ` (${r.thinkingChars.toLocaleString()} chars in all)` : ""}</h5>
      <BoundedText text={r.thinkingPreview} preview={1500} maxHeight="10rem" class={TEXT} />
    {/if}
  </div>
{/if}

<style>
  .stack { display: grid; gap: 8px; min-width: 0; }
  .meta { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .err { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text); overflow-wrap: anywhere; }
  h5 { margin: 4px 0 0; font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); }
  .tc { display: grid; gap: 4px; justify-items: start; min-width: 0; }
  .tc > :global(div) { width: 100%; }
  code { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); }
</style>
