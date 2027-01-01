<script lang="ts">
  /**
   * Compact horizontal strip displaying sticky durable ChatSession state
   * (paused goal, activated skills, hydrated MCP servers, active grants,
   * live child runs) and prompt-cache telemetry. Renders nothing when empty.
   */
  import { untrack } from "svelte";
  import { CORTEX_SERVER_URL } from "$lib/constants.js";
  import { stickyStateChips, type StickyStateChipsOptions } from "$lib/chat-sticky-state.js";
  import { pendingApprovals } from "$lib/stores/approval-watcher.js";
  import { tooltip } from "$lib/actions/tooltip.js";
  import type {
    SessionCacheTelemetryWire,
    SessionSnapshotWire,
  } from "$lib/stores/chat-types.js";

  interface Props {
    sessionId?: string;
    snapshot?: SessionSnapshotWire | null;
    telemetry?: SessionCacheTelemetryWire | null;
    /** Turn count trigger to refresh sticky state after a turn completes. */
    turnCount?: number;
    /** Avoid redundant fetches while a turn is mid-stream. */
    sending?: boolean;
    /** Optional explicit override for whether this session has pending approvals. */
    hasPendingApprovals?: boolean;
    /** Optional current run status for suppressing stale paused-goal chips. */
    runStatus?: StickyStateChipsOptions["runStatus"];
  }

  let {
    sessionId = "",
    snapshot = undefined,
    telemetry = undefined,
    turnCount = 0,
    sending = false,
    hasPendingApprovals = undefined,
    runStatus = undefined,
  }: Props = $props();

  let fetchedSnapshot = $state<SessionSnapshotWire | undefined>(undefined);
  let fetchedTelemetry = $state<SessionCacheTelemetryWire | undefined>(undefined);

  $effect(() => {
    const id = sessionId.trim();
    const count = turnCount;
    const busy = sending;
    if (!id || snapshot !== undefined) {
      untrack(() => {
        fetchedSnapshot = undefined;
        fetchedTelemetry = undefined;
      });
      return;
    }
    untrack(() => {
      if (fetchedSnapshot && fetchedSnapshot.sessionId !== id) {
        fetchedSnapshot = undefined;
        fetchedTelemetry = undefined;
      }
    });
    if (busy && count > 0) return;
    const ac = new AbortController();
    void fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(id)}`, {
      signal: ac.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { sessionSnapshot?: SessionSnapshotWire; cacheTelemetry?: SessionCacheTelemetryWire } | null) => {
        if (ac.signal.aborted || !data) return;
        fetchedSnapshot = data.sessionSnapshot;
        fetchedTelemetry = data.cacheTelemetry;
      })
      .catch(() => {
        /* best-effort read; never interrupt chat UX */
      });
    return () => ac.abort();
  });

  const effectiveSnapshot = $derived(snapshot ?? fetchedSnapshot);
  const effectiveTelemetry = $derived(telemetry ?? fetchedTelemetry);
  const derivedHasPendingApprovals = $derived(
    sessionId.trim().length > 0
      ? $pendingApprovals.some((a) => a.chatSessionId === sessionId.trim())
      : $pendingApprovals.length > 0,
  );
  const effectiveHasPendingApprovals = $derived(hasPendingApprovals ?? derivedHasPendingApprovals);
  const chips = $derived(
    stickyStateChips(effectiveSnapshot, effectiveTelemetry, {
      ...(sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
      hasPendingApprovals: effectiveHasPendingApprovals,
      ...(runStatus !== undefined ? { runStatus } : {}),
    }),
  );
</script>

{#if chips.length > 0}
  <div
    class="sticky-strip mx-auto w-full max-w-[var(--cortex-chat-col)]"
    role="region"
    aria-label="Session state"
    data-testid="chat-sticky-state-chips"
  >
    {#each chips as chip (chip.id)}
      <span
        class="sticky-chip"
        data-tone={chip.tone}
        data-chip-kind={chip.kind}
        use:tooltip={chip.title}
      >
        <span class="sticky-label">{chip.label}</span>
        {#if chip.value !== undefined}
          <span class="sticky-val">{chip.value}</span>
        {/if}
      </span>
    {/each}
  </div>
{/if}

<style>
  .sticky-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    padding: 0 2px 6px;
    min-width: 0;
  }

  .sticky-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    max-width: min(19rem, 100%);
    height: 22px;
    padding: 0 8px;
    border-radius: var(--cortex-r-chip);
    border: 1px solid var(--cortex-line);
    background: var(--cortex-surface-1);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-2xs);
    line-height: 1.2;
    white-space: nowrap;
  }

  .sticky-chip[data-tone="accent"] {
    border-color: rgb(var(--cortex-accent-rgb) / 0.28);
    background: var(--cortex-accent-tint);
    color: var(--cortex-accent);
  }

  .sticky-chip[data-tone="io"] {
    border-color: rgb(var(--cortex-io-rgb) / 0.28);
    background: var(--cortex-io-tint);
    color: var(--cortex-io);
  }

  .sticky-chip[data-tone="warning"] {
    border-color: rgb(var(--cortex-warn-rgb) / 0.34);
    background: var(--cortex-warn-tint);
    color: var(--cortex-warn);
  }

  .sticky-chip[data-tone="ok"] {
    border-color: rgb(var(--cortex-ok-rgb) / 0.28);
    background: var(--cortex-ok-tint);
    color: var(--cortex-ok);
  }

  .sticky-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sticky-val {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    flex-shrink: 0;
  }
</style>
