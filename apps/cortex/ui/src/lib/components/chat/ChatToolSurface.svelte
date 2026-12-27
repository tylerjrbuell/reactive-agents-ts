<script lang="ts">
  /**
   * Chat Inspector `Tool Surface` tab (`#653`).
   *
   * Displays truthful live data from `ToolSurfaceResolvedEmitted` for the
   * selected chat turn/run, or the session's configured effective tool surface
   * before any run has fired. Shows `N active · M lazy`, posture badge,
   * `"MCP read-only hints auto-run"` default note, filterable rows with source,
   * status, `ToolEffect` / MCP annotation badges, and the governing rule linking
   * cleanly to `Settings > Trust Rules`.
   */
  import { untrack } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import Input from "$lib/components/kit/Input.svelte";
  import {
    CHAT_TOOL_SURFACE_STATUS_FILTERS,
    chatToolSurfaceAnnotationLabel,
    chatToolSurfaceAnnotationTone,
    chatToolSurfaceStatusLabel,
    chatToolSurfaceStatusTone,
    fetchChatToolSurface,
    filterChatToolSurfaceRows,
    formatChatToolSurfaceReason,
    formatChatToolSurfaceSummary,
    type ChatToolSurfaceStatus,
    type ChatToolSurfaceWire,
  } from "$lib/chat-tool-surface.js";

  interface Props {
    /** Active chat session id used to fetch live or configured tool surface. */
    sessionId?: string;
    /** Optional selected turn run id for live `tool-surface-resolved` data. */
    runId?: string;
    /** Optional pre-seeded surface (used in SSR tests and Playwright fixture harness). */
    initialSurface?: ChatToolSurfaceWire;
    /** Skip network fetch when pre-seeded in tests. */
    skipLoad?: boolean;
  }

  const { sessionId, runId, initialSurface, skipLoad = false }: Props = $props();

  let surface = $state<ChatToolSurfaceWire | null>(untrack(() => initialSurface ?? null));
  let loading = $state(untrack(() => !skipLoad && initialSurface === undefined && Boolean(sessionId)));
  let error = $state<string | null>(null);
  let query = $state("");
  let statusFilter = $state<"all" | ChatToolSurfaceStatus>("all");

  let lastKey = "";
  $effect(() => {
    if (skipLoad) return;
    const sid = sessionId?.trim();
    if (!sid) {
      surface = null;
      loading = false;
      error = null;
      return;
    }
    const key = `${sid}:${runId ?? ""}`;
    if (key === lastKey) return;
    lastKey = key;
    loading = true;
    error = null;
    void fetchChatToolSurface(sid, runId).then((res) => {
      if (lastKey !== key) return;
      loading = false;
      if (!res.ok) {
        error = res.error;
        return;
      }
      surface = res.surface;
    });
  });

  const visibleRows = $derived(
    surface ? filterChatToolSurfaceRows(surface.rows, { query, status: statusFilter }) : [],
  );
</script>

<section class="cts" aria-label="Chat tool surface" data-testid="chat-tool-surface">
  {#if loading && !surface}
    <p class="cts-note" role="status">Loading tool surface…</p>
  {:else if error}
    <p class="cts-error" role="alert">Could not load tool surface: {error}</p>
  {:else if !surface}
    <p class="cts-note" data-testid="chat-tool-surface-empty">
      Start or select a chat session to inspect its effective tool surface.
    </p>
  {:else}
    <header class="cts-header">
      <div class="cts-summary-row">
        <span class="cts-summary" data-testid="chat-tool-surface-summary">
          {formatChatToolSurfaceSummary(surface.counts)}
        </span>
        <span data-testid="chat-tool-surface-posture">
          <Badge tone="neutral">{surface.posture}</Badge>
        </span>
      </div>
      <div class="cts-meta-row">
        <span class="cts-mcp-note" data-testid="chat-tool-surface-mcp-note">
          <Icon name="shield" size="sm" />
          <span>{surface.mcpAutoDefaultNote}</span>
        </span>
        {#if surface.source === "run-event" && surface.iteration !== undefined}
          <span class="cts-iter">
            Iter {surface.iteration}{surface.resolutions && surface.resolutions > 1 ? ` of ${surface.resolutions}` : ""}
          </span>
        {/if}
      </div>
      {#if surface.source === "session-config"}
        <p class="cts-prerun" data-testid="chat-tool-surface-prerun-note">
          No run has fired yet — showing this chat's configured effective tool surface.
        </p>
      {/if}
    </header>

    <div class="cts-controls">
      <Input
        id="chat-tool-surface-search"
        type="search"
        bind:value={query}
        placeholder="Filter tools, sources, or rules…"
        aria-label="Filter tool surface"
        mono
      />
      <div class="cts-pills" role="group" aria-label="Filter by status">
        {#each CHAT_TOOL_SURFACE_STATUS_FILTERS as f (f.id)}
          {@const count = f.id === "all" ? surface.rows.length : surface.counts[f.id]}
          <button
            type="button"
            class="cts-pill"
            class:active={statusFilter === f.id}
            onclick={() => (statusFilter = f.id)}
            data-testid="chat-tool-surface-filter-{f.id}"
          >
            <span>{f.label}</span>
            <span class="cts-pill-count">{count}</span>
          </button>
        {/each}
      </div>
    </div>

    {#if visibleRows.length === 0}
      <p class="cts-note">No tools match the current filter.</p>
    {:else}
      <ul class="cts-list">
        {#each visibleRows as row (row.name)}
          <li
            class="cts-row"
            class:is-excluded={row.status === "excluded"}
            data-testid="chat-tool-surface-row"
          >
            <div class="cts-row-head">
              <code class="cts-name" use:tooltip={row.name}>{row.name}</code>
              <div class="cts-badges">
                <Badge tone={chatToolSurfaceStatusTone(row.status)}>
                  {chatToolSurfaceStatusLabel(row.status)}
                </Badge>
                <Badge tone={chatToolSurfaceAnnotationTone(row)}>
                  {chatToolSurfaceAnnotationLabel(row)}
                </Badge>
              </div>
            </div>

            <div class="cts-row-sub">
              <span class="cts-source">{row.source}</span>
              <span aria-hidden="true">·</span>
              {#if row.governingRule.settingsHref}
                <a
                  class="cts-rule-link"
                  href={row.governingRule.settingsHref}
                  data-testid="chat-tool-surface-rule-link"
                >
                  {row.governingRule.label}
                </a>
              {:else}
                <span class="cts-rule">{row.governingRule.label}</span>
              {/if}
            </div>

            {#if row.reason}
              <p class="cts-reason">{formatChatToolSurfaceReason(row.reason)}</p>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</section>

<style>
  .cts {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    font-size: var(--cortex-t-sm, 13px);
    color: var(--cortex-text);
  }
  .cts-header {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: var(--cortex-r-ctl, 8px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-2);
    min-width: 0;
  }
  .cts-summary-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .cts-summary {
    font-size: var(--cortex-t-sm, 13px);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text);
  }
  .cts-meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    color: var(--cortex-text-2);
  }
  .cts-mcp-note {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--cortex-text-2);
  }
  .cts-iter {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    color: var(--cortex-text-3);
  }
  .cts-prerun {
    margin: 0;
    padding-top: 4px;
    border-top: 1px solid var(--cortex-line);
    font-size: 11px;
    line-height: 1.4;
    color: var(--cortex-text-3);
  }
  .cts-controls {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .cts-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .cts-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: var(--cortex-r-chip, 999px);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-size: 11px;
    cursor: pointer;
    transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
  }
  .cts-pill:hover {
    color: var(--cortex-text);
    background: var(--cortex-surface-2);
  }
  .cts-pill.active {
    border-color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
    font-weight: 500;
  }
  .cts-pill-count {
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: 10px;
    color: var(--cortex-text-3);
  }
  .cts-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .cts-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 9px 11px;
    border: 1px solid var(--cortex-line);
    border-left-width: 3px;
    border-radius: var(--cortex-r-ctl, 8px);
    background: var(--cortex-surface-1);
    min-width: 0;
  }
  .cts-row.is-excluded {
    border-left-color: var(--cortex-warn);
  }
  .cts-row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .cts-name {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-xs, 12px);
    font-weight: 600;
    color: var(--cortex-text);
    overflow-wrap: anywhere;
    min-width: 0;
    flex: 1 1 140px;
  }
  .cts-badges {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  .cts-row-sub {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--cortex-text-3);
    min-width: 0;
  }
  .cts-source {
    font-family: var(--cortex-font-data);
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
  }
  .cts-rule-link {
    color: var(--cortex-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
    overflow-wrap: anywhere;
  }
  .cts-rule-link:hover {
    opacity: 0.85;
  }
  .cts-rule {
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
  }
  .cts-reason {
    margin: 0;
    font-size: 11px;
    line-height: 1.4;
    color: var(--cortex-text-2);
    overflow-wrap: anywhere;
  }
  .cts-note {
    margin: 0;
    font-size: var(--cortex-t-xs, 12px);
    color: var(--cortex-text-3);
  }
  .cts-error {
    margin: 0;
    font-size: var(--cortex-t-xs, 12px);
    color: var(--cortex-bad);
  }
</style>
