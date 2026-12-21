<script lang="ts">
  /**
   * Compact Policy Audit Log row for `BotSettingsPanel` -> Permissions.
   * Shows recent grant/deny/approval decisions recorded in `cortex_events`
   * via `GET /api/autonomics/:id/audit`, with an honest empty state when none exist.
   */
  import { untrack } from "svelte";
  import { formatRelativeTime } from "@reactive-agents/ui-core";
  import {
    auditDecisionLabel,
    auditDecisionTone,
    fetchBotAuditLog,
    type PolicyAuditEntry,
  } from "$lib/bot-policy.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";

  interface Props {
    agentId: string;
  }

  let { agentId }: Props = $props();

  let open = $state(false);
  let entries = $state<readonly PolicyAuditEntry[]>([]);
  let loading = $state(false);

  $effect(() => {
    const id = agentId;
    const ctrl = new AbortController();
    untrack(() => {
      loading = true;
      void fetchBotAuditLog(id, 25, undefined, fetch, ctrl.signal)
        .then((res) => {
          if (!ctrl.signal.aborted) entries = res;
        })
        .catch(() => {
          if (!ctrl.signal.aborted) entries = [];
        })
        .finally(() => {
          if (!ctrl.signal.aborted) loading = false;
        });
    });
    return () => ctrl.abort();
  });

  const deniedCount = $derived(entries.filter((e) => e.decision === "deny").length);
</script>

<div class="au-item" data-testid="bs-item-audit">
  <button
    type="button"
    class="au-row-btn"
    aria-expanded={open}
    onclick={() => { open = !open; }}
    data-testid="bs-row-audit"
  >
    <span class="au-ico"><Icon name="list" size="sm" /></span>
    <span class="au-label-col">
      <span class="au-row-title">Policy audit log</span>
      <span class="au-row-sub">Recent grant, deny, and approval decisions for this bot</span>
    </span>
    <Badge tone={deniedCount > 0 ? "bad" : entries.length > 0 ? "accent" : "neutral"} data>
      {#if loading}
        Loading…
      {:else if entries.length === 0}
        No entries
      {:else if deniedCount > 0}
        {entries.length} · {deniedCount} denied
      {:else}
        {entries.length} {entries.length === 1 ? "entry" : "entries"}
      {/if}
    </Badge>
    <span class="au-chev" class:open><Icon name="chevron" size="sm" /></span>
  </button>

  {#if open}
    <div class="au-drawer" data-testid="bs-drawer-audit">
      {#if entries.length === 0}
        <p class="au-empty" data-testid="bs-audit-empty">
          No policy decisions recorded yet. Grant, deny, and approval events from this bot's runs will appear here.
        </p>
      {:else}
        <ul class="au-list" data-testid="bs-audit-list">
          {#each entries as entry (entry.id)}
            <li class="au-entry">
              <Badge tone={auditDecisionTone(entry.decision)}>{auditDecisionLabel(entry.decision)}</Badge>
              <span class="au-res">{entry.resource}</span>
              <span class="au-reason">{entry.reason}</span>
              <span class="au-meta">
                {formatRelativeTime(entry.ts, Date.now())}
                {#if entry.runId}
                  · <a class="au-link" href="/run/{encodeURIComponent(entry.runId)}">run</a>
                {/if}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</div>

<style>
  .au-row-btn {
    width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px 16px;
    text-align: left; background: transparent; border: 0; color: inherit;
    font-family: var(--cortex-font-ui); box-sizing: border-box; cursor: pointer;
    transition: background var(--cortex-d-fast) ease;
  }
  .au-row-btn:hover { background: var(--cortex-surface-2); }
  .au-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; flex: none; border-radius: var(--cortex-r-ctl);
    border: 1px solid var(--cortex-line); background: var(--cortex-surface-2); color: var(--cortex-text-2);
  }
  .au-label-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
  .au-row-title { font-size: var(--cortex-t-sm); font-weight: 500; color: var(--cortex-text); }
  .au-row-sub { font-size: var(--cortex-t-xs); color: var(--cortex-text-3); }
  .au-chev {
    display: inline-flex; align-items: center; color: var(--cortex-text-3); flex: none;
    transition: transform var(--cortex-d-fast) var(--cortex-ease-out);
  }
  .au-chev.open { transform: rotate(90deg); color: var(--cortex-text-2); }
  .au-drawer {
    display: flex; flex-direction: column; gap: 8px;
    padding: 12px 16px 14px 56px; border-top: 1px solid var(--cortex-line); background: var(--cortex-surface-2);
  }
  .au-empty { margin: 0; font-size: var(--cortex-t-xs); color: var(--cortex-text-3); line-height: 1.5; }
  .au-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .au-entry {
    display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto; align-items: center; gap: 8px;
    padding: 8px 10px; border: 1px solid var(--cortex-line); border-radius: var(--cortex-r-ctl);
    background: var(--cortex-surface-1); font-size: var(--cortex-t-xs);
  }
  .au-res { font-family: var(--cortex-font-data); color: var(--cortex-io); white-space: nowrap; }
  .au-reason { color: var(--cortex-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .au-meta { font-family: var(--cortex-font-data); font-size: var(--cortex-t-2xs); color: var(--cortex-text-3); white-space: nowrap; }
  .au-link { color: var(--cortex-accent); text-decoration: none; }
  .au-link:hover { text-decoration: underline; }
  @media (max-width: 680px) {
    .au-drawer { padding: 12px 14px 14px; }
    .au-entry { grid-template-columns: auto minmax(0, 1fr); }
    .au-reason { grid-column: 1 / -1; white-space: normal; }
  }
</style>
