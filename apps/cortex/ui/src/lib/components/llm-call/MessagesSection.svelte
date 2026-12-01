<script lang="ts">
  /** The message thread sent with this call, each message bounded. */
  import BoundedText from "$lib/components/BoundedText.svelte";
  import NotRecorded from "./NotRecorded.svelte";
  import type { CallDiff, CallInspection } from "$lib/llm-call-inspection.js";

  interface Props { call: CallInspection; diff: CallDiff | null }
  const { call }: Props = $props();
</script>

{#if !call.messages}
  <NotRecorded what="The message thread" />
{:else if call.messages.length === 0}
  <p class="meta">No messages were sent.</p>
{:else}
  <div class="thread">
    {#each call.messages as m, i (i)}
      <div class="msg" data-role={m.role}>
        <span class="role">{m.role}{m.parts > 0 ? ` · ${m.parts} non-text ${m.parts === 1 ? "part" : "parts"}` : ""}{m.truncated ? " · clipped" : ""}</span>
        <BoundedText text={m.content} preview={1200} maxHeight="10rem" class="text-[12px] text-[var(--cortex-text-2)]" />
      </div>
    {/each}
  </div>
{/if}

<style>
  .meta { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .thread { display: grid; gap: 8px; min-width: 0; }
  .msg { display: grid; gap: 2px; padding-left: 10px; border-left: 2px solid var(--cortex-line-strong); min-width: 0; }
  .msg[data-role="assistant"] { border-left-color: var(--cortex-accent); }
  .msg[data-role="tool"] { border-left-color: var(--cortex-io); }
  .role { font-size: var(--cortex-t-xs); font-weight: 600; color: var(--cortex-text-2); text-transform: capitalize; }
</style>
