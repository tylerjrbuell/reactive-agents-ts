<script lang="ts">
  /**
   * The sub-agents this run started, as an indented tree: name, status, task and how each ended,
   * each linking to its own run view. Read-only, from ingested `AgentStarted` / `AgentCompleted`
   * (`lib/run-children.ts`). Renders nothing for a run with no children.
   */
  import { getContext } from "svelte";
  import Status from "$lib/components/kit/Status.svelte";
  import { runChildrenOf } from "$lib/run-children.js";
  import type { AgentStore } from "$lib/stores/agent-store.js";

  interface Props {
    /** The viewed run; its children come from the desk store's delegation forest. */
    runId: string;
  }
  const { runId }: Props = $props();
  const hierarchy = getContext<AgentStore>("agentStore").hierarchy;
  const rows = $derived(runChildrenOf($hierarchy, runId));
</script>

{#if rows.length > 0}
  <section class="kids" data-testid="run-children" aria-label="Sub-agents">
    <h3 class="h">Sub-agents <span class="n">{rows.length}</span></h3>
    <ul>
      {#each rows as r (r.runId)}
        <li style:padding-left="{(r.depth - 1) * 16}px" data-testid="run-child" data-depth={r.depth}>
          <span class="cx-sr-only">Sub-agent level {r.depth}:</span>
          <a class="name" href={r.href}>{r.name}</a>
          <Status tone={r.status.tone} label={r.status.label} />
          {#if r.result}<span class="res">{r.result}</span>{/if}
          {#if r.task}<span class="task">{r.task}</span>{/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .kids { display: grid; gap: 6px; padding: 8px 12px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); min-width: 0; }
  .h { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .n { margin-left: 4px; font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); font-weight: 400; color: var(--cortex-text-3); }
  ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-width: 0; font-size: var(--cortex-t-sm); }
  .name { color: var(--cortex-text); text-decoration: underline; text-underline-offset: 2px; }
  .name:hover { color: var(--cortex-accent); }
  .name:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  .cx-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  li { position: relative; }
  .res { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .task { min-width: 0; flex: 1 1 12rem; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
</style>
