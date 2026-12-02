<script lang="ts">
  /**
   * Tools that failed in the window: failures of calls, the rate, how many runs were
   * hit and the most repeated error (clipped). A tool that keeps rejecting its
   * arguments, such as a validation error, shows here even when every run it appeared in
   * still ended well. The tool name links to the filtered dashboard.
   */
  import { failuresHref, percent, withFilter, type FailureQuery, type FailureView } from "$lib/failures.js";

  interface Props {
    tools: FailureView["report"]["tools"];
    query: FailureQuery;
  }
  const { tools, query }: Props = $props();

  const hrefOf = (tool: string): string => failuresHref(withFilter(query, "tool", tool));
  const active = (tool: string): boolean => query.filter.tool === tool;
</script>

<section class="tt" aria-label="Tool failures" data-testid="tool-failures">
  <h3>Tool failures</h3>
  {#if tools.length === 0}
    <p class="none">No tool call failed in this window.</p>
  {:else}
    <table>
      <caption class="sr">Tools with failed calls</caption>
      <thead>
        <tr><th scope="col">Tool</th><th scope="col" class="n">Failed</th><th scope="col" class="n">Rate</th><th scope="col" class="n">Runs hit</th><th scope="col">Most common error</th></tr>
      </thead>
      <tbody>
        {#each tools as t (t.tool)}
          <tr class:on={active(t.tool)}>
            <th scope="row"><a href={hrefOf(t.tool)} aria-current={active(t.tool) ? "true" : undefined} data-sveltekit-noscroll>{t.tool}</a></th>
            <td class="n"><b>{t.failures}</b> of {t.calls}</td>
            <td class="n">{percent(t.failureRate)}</td>
            <td class="n">{t.runsAffected}</td>
            <td class="err">{t.topError ?? "no error text recorded"}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</section>

<style>
  .tt { display: grid; gap: 6px; min-width: 0; }
  h3 { margin: 0; font-size: var(--cortex-t-sm); font-weight: 600; color: var(--cortex-text); }
  .none { margin: 0; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  table { width: 100%; border-collapse: collapse; font-size: var(--cortex-t-xs); }
  th, td { padding: 6px 8px; text-align: left; border-bottom: 1px solid var(--cortex-line); vertical-align: top; }
  thead th { color: var(--cortex-text-2); font-weight: 600; }
  tbody th { font-weight: 400; font-family: var(--cortex-font-data); }
  tbody tr.on { background: var(--cortex-surface-2); }
  .n { text-align: right; font-family: var(--cortex-font-data); white-space: nowrap; }
  .n b { font-weight: 600; color: var(--cortex-text); }
  .err { color: var(--cortex-text-2); min-width: 0; overflow-wrap: anywhere; }
  tbody th { overflow-wrap: anywhere; }
  /* Phones: a fixed layout lets the long tool name and error text wrap inside the column; Rate and Runs hit stay in the run list. */
  @media (max-width: 600px) {
    table { table-layout: fixed; }
    th:nth-child(3), td:nth-child(3), th:nth-child(4), td:nth-child(4) { display: none; }
    .n { width: 84px; white-space: normal; }
  }
  a { color: var(--cortex-text); text-decoration: underline; text-decoration-color: var(--cortex-line-strong); text-underline-offset: 3px; }
  a:hover { text-decoration-color: currentColor; }
  a:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 2px; border-radius: 3px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
