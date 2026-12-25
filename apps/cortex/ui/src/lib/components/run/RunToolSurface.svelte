<script lang="ts">
  /**
   * The inspector's Tool surface tab: which tools the model could see and call on the run's latest
   * iteration (one model call), and why each other tool was left out. It answers "why can't the
   * agent see tool X". Rows come from ui-core `foldToolSurface` (the kernel's
   * `ToolSurfaceResolvedEmitted` event); reasons are put in plain words by `lib/tool-surface-view.ts`, and an unknown
   * reason shows as recorded. A tool in neither list was never registered for the run.
   */
  import type { ToolSurfaceRow, ToolSurfaceStatus, ToolSurfaceView } from "@reactive-agents/ui-core";
  import { filterToolSurface, toolSurfaceReasonText } from "$lib/tool-surface-view.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Input from "$lib/components/kit/Input.svelte";

  interface Props {
    /** The run's latest resolved surface; `undefined` when the run recorded none. */
    view: ToolSurfaceView | undefined;
    /** Search text the tab opens with. */
    initialQuery?: string;
  }
  let { view, initialQuery = "" }: Props = $props();

  // svelte-ignore state_referenced_locally
  let query = $state(initialQuery);

  const GROUPS: readonly { readonly status: ToolSurfaceStatus; readonly title: string; readonly hint: string }[] = [
    { status: "callable", title: "Callable", hint: "Shown to the model and callable." },
    { status: "listed", title: "Shown, not callable", hint: "The model sees these but cannot call them this iteration." },
    { status: "hidden", title: "Hidden", hint: "Left out of what the model sees." },
  ];

  const shown = $derived(view ? filterToolSurface(view.rows, query) : []);
  const rowsOf = (status: ToolSurfaceStatus): readonly ToolSurfaceRow[] => shown.filter((r) => r.status === status);
</script>

<section class="ts" aria-label="Tool surface">
  {#if !view}
    <p class="note">
      This run did not record a tool surface. It is recorded on each model call, so a run that never reached one, or an older run, has none.
    </p>
  {:else}
    <p class="sum" data-testid="tool-surface-summary">
      {view.counts.callable} callable, {view.counts.hidden} hidden{view.counts.listed > 0 ? `, ${view.counts.listed} shown but not callable` : ""}. As resolved for iteration {view.iteration}{view.resolutions > 1 ? ` (the latest of ${view.resolutions})` : ""}.
    </p>
    <Input id="tool-surface-search" type="search" bind:value={query} placeholder="Search tools or reasons" aria-label="Search tools or reasons" mono />
    {#if shown.length === 0}
      <p class="note">No tool matches "{query}".</p>
    {/if}
    {#each GROUPS as group (group.status)}
      {@const rows = rowsOf(group.status)}
      {#if rows.length > 0}
        <div class="group">
          <h3 class="gh">{group.title} <Badge data>{rows.length}</Badge></h3>
          <p class="hint">{group.hint}</p>
          <ul>
            {#each rows as row (row.name)}
              <li class="row" class:hidden={row.status === "hidden"} data-testid="tool-surface-row">
                <code class="name">{row.name}</code>
                {#if row.reason}<p class="why">{toolSurfaceReasonText(row.reason)}</p>{/if}
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    {/each}
    <p class="note">A tool that is in neither list is not registered for this run. Check the run's tools, shell and approval posture.</p>
  {/if}
</section>

<style>
  .ts { display: grid; gap: 10px; font-size: var(--cortex-t-sm); color: var(--cortex-text); }
  p, h3 { margin: 0; }
  .note, .sum, .hint { color: var(--cortex-text-2); }
  .hint { font-size: var(--cortex-t-xs); }
  .group { display: grid; gap: 4px; }
  .gh { display: flex; align-items: center; gap: 8px; font-size: var(--cortex-t-sm); font-weight: 600; }
  ul { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
  .row { display: grid; gap: 2px; padding: 8px 12px; border: 1px solid var(--cortex-line); border-left-width: 3px; border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-1); }
  .row.hidden { border-left-color: var(--cortex-warn); }
  .name { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); overflow-wrap: anywhere; }
  .why { font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow-wrap: anywhere; }
</style>
