<script lang="ts">
  /**
   * The run's task: the prompt the agent was given, from `AgentStarted.task`
   * (`runTaskOf`). Same card as the Answer panel (`RunFinalDeliverable`): header
   * with label, size and Copy. Long input is clamped to about 6 lines behind
   * Show more; expanded it scrolls inside a 40vh box so a huge task never pushes
   * the Answer or Trace away. Copy takes the whole text. With no task it says so
   * plainly, once the run has events (`settled`), so the replay's first frames
   * do not flash an empty state.
   */
  import Button from "$lib/components/kit/Button.svelte";
  import { taskIsLong } from "$lib/run-view.js";
  import { formatSize } from "$lib/text-budget.js";
  import { toast, toastCopied } from "$lib/stores/toast-store.js";

  interface Props {
    task: string | undefined;
    /** True once the run's events have loaded (or the run is over). */
    settled: boolean;
    /** `AgentStarted.taskTruncated`: the recorded task was clipped at the publisher cap. */
    clipped?: boolean;
  }
  let { task, settled, clipped = false }: Props = $props();

  let open = $state(false);
  const long = $derived(task !== undefined && taskIsLong(task));

  async function copy() {
    if (task === undefined) return;
    try {
      await navigator.clipboard.writeText(task);
      toastCopied("Task copied");
    } catch {
      toast.error("Copy failed");
    }
  }
</script>

{#if task !== undefined || settled}
  <section class="task" aria-label="Task">
    <header class="th">
      <h2>Task</h2>
      {#if task !== undefined}
        <span class="meta">{formatSize(task.length)}</span>
        <Button size="sm" variant="ghost" icon="copy" class="copy" onclick={() => void copy()}>Copy</Button>
      {/if}
    </header>
    {#if task !== undefined}
      <div class="fade" class:clamped={long && !open}>
        <pre class="text" class:clamp={long && !open} class:scroll={open}>{task}</pre>
      </div>
      {#if long}
        <div class="more"><Button size="sm" variant="ghost" icon={open ? "back" : "down"} aria-expanded={open} onclick={() => (open = !open)}>{open ? "Show less" : "Show more"}</Button></div>
      {/if}
      {#if clipped}<p class="note">The recorded task was clipped at the 64 KB cap.</p>{/if}
    {:else}
      <p class="note">No task input was recorded for this run.</p>
    {/if}
  </section>
{/if}

<style>
  /* Card tokens match RunFinalDeliverable's .answer / .ah so the two stack as one column. */
  .task { border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-panel); background: var(--cortex-surface-1); color: var(--cortex-text); min-width: 0; }
  .th { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 10px 16px; border-bottom: 1px solid var(--cortex-line); }
  h2 { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; }
  .meta { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); }
  .th :global(.copy) { margin-left: auto; }
  .fade { position: relative; }
  .text { margin: 0; padding: 14px 16px; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--cortex-font-ui); font-size: var(--cortex-t-sm); line-height: var(--cortex-lh-read); color: var(--cortex-text); }
  .text.clamp { max-height: calc(6 * 1em * var(--cortex-lh-read) + 28px); overflow: hidden; }
  .text.scroll { max-height: 40vh; overflow-y: auto; }
  .fade.clamped::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2.5em; pointer-events: none; background: linear-gradient(to bottom, transparent, var(--cortex-surface-1)); }
  .more { padding: 0 12px 10px; }
  .note { margin: 0; padding: 10px 16px 12px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
</style>
