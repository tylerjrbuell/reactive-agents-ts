<script lang="ts">
  /**
   * Failures: the cross-run view of why runs fail. The page owns the data and the URL
   * (window and filters live in the query string, so a view can be bookmarked or
   * shared); `components/failures/` draw it and `lib/failures.ts` holds the rules. The
   * diagnosis is the framework's own (the engine behind `rax-diagnose attribute --all`),
   * read from the run traces; chat turns and desk runs are both in it.
   */
  import { page } from "$app/stores";
  import CortexDeskShell from "$lib/components/CortexDeskShell.svelte";
  import FailureDashboard from "$lib/components/failures/FailureDashboard.svelte";
  import Button from "$lib/components/kit/Button.svelte";
  import IconButton from "$lib/components/kit/IconButton.svelte";
  import PageHeader from "$lib/components/kit/PageHeader.svelte";
  import {
    FAILURE_WINDOWS,
    failuresHref,
    fetchFailures,
    queryFromParams,
    windowShortLabel,
    withWindow,
    type FailureView,
  } from "$lib/failures.js";

  const query = $derived(queryFromParams($page.url.searchParams));
  let view = $state<FailureView | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let reloads = $state(0);

  // A newer request wins: a slow answer for an older URL never overwrites the page.
  $effect(() => {
    const q = query;
    void reloads;
    let current = true;
    loading = true;
    error = null;
    fetchFailures(q)
      .then((v) => {
        if (current) view = v;
      })
      .catch((e: unknown) => {
        if (current) error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        if (current) loading = false;
      });
    return () => {
      current = false;
    };
  });
</script>

<svelte:head>
  <title>Failures · Cortex</title>
</svelte:head>

<CortexDeskShell class="bg-canvas">
  <div class="page">
    <div class="wrap">
      <PageHeader title="Failures" description="Why runs fail across your agents: by cause, model, provider, strategy and tool, with who is at fault.">
        {#snippet actions()}
          <nav class="win" aria-label="Time window">
            {#each FAILURE_WINDOWS as w (w)}
              <a href={failuresHref(withWindow(query, w))} class:on={query.window === w} aria-current={query.window === w ? "true" : undefined} data-sveltekit-noscroll>{windowShortLabel(w)}</a>
            {/each}
          </nav>
          <IconButton icon="retry" label="Reload failures" disabled={loading} onclick={() => (reloads += 1)} />
          <Button icon="runs" href="/runs">All runs</Button>
        {/snippet}
      </PageHeader>
    </div>

    <div class="wrap body">
      {#if error}
        <div class="note err" role="alert">
          <span>Could not load failures: {error}</span>
          <Button size="sm" onclick={() => (reloads += 1)}>Retry</Button>
        </div>
      {:else if view === null}
        <p class="note" role="status">Reading run traces…</p>
      {:else}
        <div class:stale={loading} aria-busy={loading}>
          <FailureDashboard {view} {query} />
        </div>
      {/if}
    </div>
  </div>
</CortexDeskShell>

<style>
  .page { position: relative; z-index: 1; height: 100%; min-height: 0; overflow-y: auto; }
  .wrap { max-width: 1280px; margin: 0 auto; }
  .body { padding: 0 32px 48px; }
  .win { display: inline-flex; padding: 2px; border-radius: var(--cortex-r-ctl); background: var(--cortex-surface-2); box-shadow: inset 0 0 0 1px var(--cortex-line); }
  .win a { padding: 4px 12px; border-radius: 6px; font-size: var(--cortex-t-xs); color: var(--cortex-text-2); text-decoration: none; }
  .win a:hover { color: var(--cortex-text); }
  .win a.on { background: var(--cortex-surface-1); color: var(--cortex-text); box-shadow: 0 0 0 1px var(--cortex-line-strong); }
  .win a:focus-visible { outline: 2px solid var(--cortex-focus); outline-offset: 1px; }
  .note { margin: 24px 0; text-align: center; font-size: var(--cortex-t-sm); color: var(--cortex-text-2); }
  .err { display: flex; justify-content: center; align-items: center; gap: 12px; color: var(--cortex-bad); }
  .stale { opacity: 0.6; transition: opacity var(--cortex-d-fast) var(--cortex-ease-out); }
  @media (prefers-reduced-motion: reduce) { .stale { transition: none; } }
</style>
