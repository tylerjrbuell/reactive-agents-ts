<script lang="ts">
  /**
   * The runs behind the numbers: failed runs, successes the framework doubts, and any
   * run with a failed tool call, newest first. Each run opens its page, where the "Why
   * it ended" card shows the evidence. Dumb.
   */
  import Badge from "$lib/components/kit/Badge.svelte";
  import { outcomeLabel, runHref, startedLabel, verdictLabel, type FailureView } from "$lib/failures.js";

  interface Props {
    runs: FailureView["runs"];
    /** Runs matching the current filter; more than `runs.length` when the list is cut. */
    matched: number;
  }
  const { runs, matched }: Props = $props();

  const tone = (o: FailureView["runs"][number]["outcome"]): "bad" | "warn" | "neutral" | "ok" =>
    o === "failed" ? "bad" : o === "flagged" ? "warn" : o === "ok" ? "ok" : "neutral";
</script>

<section class="rl" id="failure-runs" aria-label="Runs behind the numbers" data-testid="failure-runs">
  <h3>Runs behind the numbers</h3>
  {#if runs.length === 0}
    <p class="none">No failed run, doubted success or failed tool call matches.</p>
  {:else}
    <ul>
      {#each runs as r (r.runId)}
        <li>
          <a class="row" href={runHref(r.runId)} data-sveltekit-preload-data="hover">
            <span class="when">{startedLabel(r.startedAt)}</span>
            <span class="what">
              <span class="head">{r.headline}</span>
              <span class="meta">{r.model} · {r.provider} · {r.strategy}</span>
            </span>
            <span class="tags">
              <Badge tone={tone(r.outcome)}>{outcomeLabel(r.outcome)}</Badge>
              {#if r.verdict !== "not-failed"}<Badge>{verdictLabel(r.verdict)}</Badge>{/if}
              {#if r.toolFailures > 0}<Badge tone="io" data>{r.toolFailures} tool failure{r.toolFailures === 1 ? "" : "s"}</Badge>{/if}
            </span>
          </a>
        </li>
      {/each}
    </ul>
    {#if matched > runs.length}<p class="none">Showing the newest {runs.length} runs. Narrow the filters to see others.</p>{/if}
  {/if}
</section>

<style>
  .rl { display: grid; gap: 6px; min-width: 0; }
  h3 { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .none { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  ul { margin: 0; padding: 0; list-style: none; display: grid; }
  .row { display: grid; grid-template-columns: 124px minmax(0, 1fr) auto; align-items: center; gap: 12px; padding: 8px; border-bottom: 1px solid var(--cortex-line); color: var(--cortex-text); text-decoration: none; }
  .row:hover { background: var(--cortex-surface-2); }
  .row:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: -2px; }
  .when { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); }
  .what { display: grid; min-width: 0; }
  .head { font-size: var(--cortex-t-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .meta { font-family: var(--cortex-font-data); font-size: var(--cortex-t-xs); color: var(--cortex-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tags { display: inline-flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
  @media (max-width: 720px) { .row { grid-template-columns: minmax(0, 1fr); } .tags { justify-content: flex-start; } }
</style>
