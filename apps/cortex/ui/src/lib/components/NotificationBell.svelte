<script lang="ts">
  /**
   * TopBar Notification Bell popover for actionable C1 `RunLedger` items
   * (`DecisionGate`s and `needs_you` `WorkItem`s). Replaces the always-visible
   * Inbox row in the left sidebar. Dismisses on Escape and outside click.
   */
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Badge from "$lib/components/kit/Badge.svelte";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    formatInboxTimestamp,
    gateKindLabel,
    sliceInspectorFacts,
    workItemStatusLabel,
    workItemStatusTone,
  } from "$lib/bot-inbox.js";
  import { botInboxStore } from "$lib/stores/bot-inbox-store.js";

  let open = $state(false);
  let wrapEl = $state<HTMLDivElement | null>(null);

  const inbox = $derived($botInboxStore);
  const slices = $derived(sliceInspectorFacts(inbox.projection, { maxClosed: 0, maxStimuli: 0 }));
  const count = $derived(slices.attentionCount);
  const gates = $derived(slices.needsYouGates.slice(0, 6));
  const items = $derived(slices.needsYouItems.slice(0, 6));
  const hasActionable = $derived(gates.length > 0 || items.length > 0);
  const label = $derived(count > 0 ? `Notifications (${count} pending)` : "Notifications");

  function toggle() {
    open = !open;
    if (open) {
      void botInboxStore.ensureLoaded();
    }
  }

  function close() {
    open = false;
  }

  onMount(() => {
    void botInboxStore.ensureLoaded();
    const onPointerDown = (e: PointerEvent) => {
      if (!open || !wrapEl) return;
      if (!wrapEl.contains(e.target as Node)) {
        open = false;
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (open && e.key === "Escape") {
        e.stopPropagation();
        open = false;
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  });
</script>

<div class="bell-wrap" bind:this={wrapEl} data-testid="notification-bell-wrap">
  <button
    type="button"
    class="bell-btn"
    aria-label={label}
    aria-haspopup="dialog"
    aria-expanded={open}
    use:tooltip={open ? null : label}
    data-testid="notification-bell-btn"
    onclick={toggle}
  >
    <Icon name="bell" size="md" />
    {#if count > 0}
      <span class="bell-badge" aria-hidden="true" data-testid="notification-bell-badge">
        {count > 99 ? "99+" : count}
      </span>
    {/if}
  </button>

  {#if open}
    <div
      class="bell-popover"
      role="dialog"
      aria-label="Notifications"
      data-testid="notification-bell-popover"
    >
      <header class="pop-head">
        <span class="pop-title">Notifications</span>
        {#if count > 0}
          <Badge tone="warn">{count}</Badge>
        {/if}
      </header>

      <div class="pop-body">
        {#if inbox.loading && !inbox.projection}
          <p class="pop-empty">Checking inbox…</p>
        {:else if !hasActionable}
          <p class="pop-empty">No pending notifications.</p>
        {:else}
          <ul class="pop-list">
            {#each gates as gate (gate.gateId)}
              <li>
                <a class="pop-item" href="/inbox" onclick={close}>
                  <div class="pop-item-top">
                    <Badge tone="warn">{gateKindLabel(gate.kind)}</Badge>
                    <span class="pop-time">{formatInboxTimestamp(gate.createdAt)}</span>
                  </div>
                  <p class="pop-text">{gate.prompt}</p>
                </a>
              </li>
            {/each}
            {#each items as item (item.workItemId)}
              <li>
                <a
                  class="pop-item"
                  href="/inbox?agentId={encodeURIComponent(item.agentId)}"
                  onclick={close}
                >
                  <div class="pop-item-top">
                    <Badge tone={workItemStatusTone(item.status)}>{workItemStatusLabel(item.status)}</Badge>
                    <span class="pop-time">{formatInboxTimestamp(item.updatedAt)}</span>
                  </div>
                  <p class="pop-text">{item.title}</p>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <footer class="pop-foot">
        <a
          class="pop-all"
          href="/inbox"
          data-testid="notification-bell-view-all"
          onclick={close}
        >
          View all notifications
        </a>
      </footer>
    </div>
  {/if}
</div>

<style>
  .bell-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .bell-btn {
    position: relative;
    display: inline-grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: var(--cortex-r-ctl);
    border: 0;
    background: transparent;
    color: var(--cortex-text-2);
    cursor: pointer;
  }
  .bell-btn:hover,
  .bell-btn[aria-expanded="true"] {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .bell-btn:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: 2px;
  }
  .bell-badge {
    position: absolute;
    top: 2px;
    right: 2px;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 999px;
    background: var(--cortex-warn);
    color: var(--cortex-canvas);
    font-family: var(--cortex-font-data);
    font-size: 11px;
    font-weight: 700;
    line-height: 14px;
    text-align: center;
    font-variant-numeric: tabular-nums;
    box-shadow: 0 0 0 1.5px var(--cortex-canvas);
    pointer-events: none;
  }
  .bell-popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: var(--cortex-z-pop, 60);
    width: 320px;
    max-width: min(320px, calc(100vw - 16px));
    border: 1px solid var(--cortex-line-strong);
    border-radius: var(--cortex-r-card, 10px);
    background: var(--cortex-surface-1);
    box-shadow: var(--cortex-shadow-pop);
    color: var(--cortex-text);
    overflow: hidden;
  }
  .pop-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--cortex-line);
  }
  .pop-title {
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .pop-body {
    max-height: 300px;
    overflow-y: auto;
  }
  .pop-empty {
    margin: 0;
    padding: 18px 14px;
    font-size: var(--cortex-t-xs);
    color: var(--cortex-text-3);
    text-align: center;
  }
  .pop-list {
    list-style: none;
    margin: 0;
    padding: 4px 0;
  }
  .pop-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 12px;
    color: inherit;
    text-decoration: none;
    border-bottom: 1px solid var(--cortex-line);
    transition: background var(--cortex-d-fast) ease;
  }
  .pop-list li:last-child .pop-item {
    border-bottom: 0;
  }
  .pop-item:hover {
    background: var(--cortex-surface-2);
  }
  .pop-item-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .pop-time {
    font-family: var(--cortex-font-data);
    font-size: var(--cortex-t-2xs);
    color: var(--cortex-text-3);
    white-space: nowrap;
  }
  .pop-text {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: 1.35;
    color: var(--cortex-text);
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .pop-foot {
    padding: 8px 12px;
    border-top: 1px solid var(--cortex-line);
    background: var(--cortex-surface-0, var(--cortex-canvas));
    text-align: center;
  }
  .pop-all {
    font-size: var(--cortex-t-xs);
    font-weight: 500;
    color: var(--cortex-accent);
    text-decoration: none;
  }
  .pop-all:hover {
    text-decoration: underline;
  }
  @media (prefers-reduced-motion: reduce) {
    .pop-item {
      transition: none;
    }
  }
</style>
