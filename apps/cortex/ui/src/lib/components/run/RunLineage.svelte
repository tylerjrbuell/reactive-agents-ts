<script lang="ts">
  /**
   * Where a run came from and what came from it, in the run header: "Rerun of <id>" or "Forked from
   * <id> at iteration N" with what was changed and a Compare link to the pair, and "Reruns (n)"
   * listing the runs started from this one, each with its Compare link. Renders nothing for a run
   * with neither. Words and links: `lib/rerun-lineage.ts`, `lib/run-compare.ts`.
   */
  import { tooltip } from "$lib/actions/tooltip.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import { compareHref } from "$lib/run-compare.js";
  import { runLinkOf } from "$lib/run-continuation.js";
  import { changesWords, childrenHeading, lineageParts, type RunChild, type RunLineage } from "$lib/rerun-lineage.js";

  interface Props {
    runId: string;
    lineage?: RunLineage | undefined;
    /** The runs started from this one (`children` is reserved for the snippet). */
    kids?: readonly RunChild[];
  }
  const { runId, lineage, kids = [] }: Props = $props();

  let open = $state(false);
  const origin = $derived(lineage ? runLinkOf(lineage.of) : undefined);
  const changed = $derived(lineage ? changesWords(lineage.changes, lineage.kind === "fork") : "");
  const parts = $derived(lineage ? lineageParts(lineage) : { before: "", after: "" });
</script>

{#if lineage && origin}
  <span class="lin" data-testid="run-lineage">
    <Icon name={lineage.kind === "fork" ? "steps" : "retry"} size="sm" />
    <span>{parts.before}<a class="data" href={origin.href} use:tooltip={`Open the original run (${origin.runId})`}>{origin.short}</a>{parts.after}</span>
    {#if changed}<span class="chg">({changed})</span>{/if}
    <a href={compareHref(lineage.of, runId)} data-testid="lineage-compare">Compare</a>
  </span>
{/if}

{#if kids.length > 0}
  <span class="kids">
    <button type="button" class="tog" aria-expanded={open} data-testid="lineage-children-toggle" onclick={() => (open = !open)}>
      <Icon name="chevron" size="sm" />{childrenHeading(kids)}
    </button>
  </span>
  {#if open}
    <ul class="kid-list" aria-label="Runs started from this run" data-testid="lineage-children">
      {#each kids as c (c.runId)}
        {@const l = runLinkOf(c.runId)}
        <li>
          <a class="data" href={l.href} use:tooltip={`Open the run (${c.runId})`}>{l.short}</a>
          <span>{c.lineage.kind === "fork" ? "fork" : "rerun"}</span>
          <span class="st">{c.status}</span>
          {#if c.model}<span class="data">{c.model}</span>{/if}
          {#if changesWords(c.lineage.changes, c.lineage.kind === "fork")}<span class="chg">{changesWords(c.lineage.changes, c.lineage.kind === "fork")}</span>{/if}
          <a href={compareHref(runId, c.runId)}>Compare</a>
        </li>
      {/each}
    </ul>
  {/if}
{/if}

<style>
  .lin, .kids { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--cortex-text-3); font-size: var(--cortex-t-xs); }
  .lin a, .kid-list a { color: var(--cortex-text-2); text-decoration: underline; text-underline-offset: 2px; }
  .lin a:hover, .kid-list a:hover { color: var(--cortex-text); }
  .data { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); }
  .chg { color: var(--cortex-text-3); }
  .tog { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; font: inherit; color: var(--cortex-text-2); cursor: pointer; }
  .tog:hover { color: var(--cortex-text); }
  .tog:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 4px; }
  .tog[aria-expanded="true"] :global(svg) { transform: rotate(90deg); }
  .kid-list { flex-basis: 100%; margin: 4px 0 0; padding: 0; list-style: none; display: grid; gap: 2px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .kid-list li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
  .st { color: var(--cortex-text-3); }
</style>
