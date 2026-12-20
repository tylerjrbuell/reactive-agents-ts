<script lang="ts">
  /**
   * Collapsible far-left Activity Rail:
   * - Collapsed (`48px`): uniform single-color SVG icons, crisp active bar, `use:tooltip` labels.
   * - Expanded (`172px`): icon + full sentence-case labels (`Chat`, `Runs`, `Lab`, `Evals`, `Beacon`, bottom `Settings`).
   * - Smooth width transition (instant under `prefers-reduced-motion: reduce`).
   * - Expanded/collapsed state persisted in `localStorage`.
   */
  import { onMount } from "svelte";
  import { tooltip } from "$lib/actions/tooltip.js";
  import Icon from "$lib/components/kit/Icon.svelte";
  import {
    ACTIVITY_RAIL_ITEMS,
    ACTIVITY_RAIL_SETTINGS,
    isActivityItemActive,
    readActivityRailExpanded,
    toggleActivityRailExpanded,
  } from "$lib/activity-rail.js";

  interface Props {
    pathname: string;
    running?: number;
  }

  let { pathname, running = 0 }: Props = $props();

  let expanded = $state(false);

  onMount(() => {
    expanded = readActivityRailExpanded();
  });

  function toggle() {
    expanded = toggleActivityRailExpanded(expanded);
  }
</script>

<nav
  class="activity-rail"
  class:expanded
  aria-label="Primary navigation"
  data-testid="activity-rail"
  data-tour="activity-rail"
  data-expanded={expanded ? "true" : "false"}
>
  <div class="rail-group">
    {#each ACTIVITY_RAIL_ITEMS as item (item.id)}
      {@const active = isActivityItemActive(pathname, item.href)}
      <a
        href={item.href}
        class="rail-item"
        class:active
        aria-current={active ? "page" : undefined}
        aria-label={item.id === "runs" && running > 0 ? `${item.label} (${running} running)` : item.label}
        data-tour="nav-{item.id}"
        use:tooltip={expanded ? null : item.id === "runs" && running > 0 ? `${item.label} (${running} live)` : item.label}
      >
        <span class="rail-icon">
          <Icon name={item.icon} size="md" />
          {#if !expanded && item.id === "runs" && running > 0}
            <span class="live-dot" aria-hidden="true"></span>
          {/if}
        </span>
        {#if expanded}
          <span class="rail-label">{item.label}</span>
          {#if item.id === "runs" && running > 0}
            <span class="rail-count">{running}</span>
          {/if}
        {/if}
      </a>
    {/each}
  </div>

  <div class="rail-bottom">
    <a
      href={ACTIVITY_RAIL_SETTINGS.href}
      class="rail-item"
      class:active={isActivityItemActive(pathname, ACTIVITY_RAIL_SETTINGS.href)}
      aria-current={isActivityItemActive(pathname, ACTIVITY_RAIL_SETTINGS.href) ? "page" : undefined}
      aria-label={ACTIVITY_RAIL_SETTINGS.label}
      data-tour="nav-settings"
      use:tooltip={expanded ? null : ACTIVITY_RAIL_SETTINGS.label}
    >
      <span class="rail-icon">
        <Icon name={ACTIVITY_RAIL_SETTINGS.icon} size="md" />
      </span>
      {#if expanded}
        <span class="rail-label">{ACTIVITY_RAIL_SETTINGS.label}</span>
      {/if}
    </a>

    <button
      type="button"
      class="rail-item rail-toggle"
      aria-expanded={expanded}
      aria-label={expanded ? "Collapse navigation rail" : "Expand navigation rail"}
      use:tooltip={expanded ? "Collapse rail" : "Expand rail"}
      data-testid="activity-rail-toggle"
      onclick={toggle}
    >
      <span class="rail-icon">
        <Icon name={expanded ? "panel-left-close" : "panel-left-open"} size="md" />
      </span>
      {#if expanded}
        <span class="rail-label">Collapse</span>
      {/if}
    </button>
  </div>
</nav>

<style>
  .activity-rail {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    width: 48px;
    flex-shrink: 0;
    padding: 8px 6px;
    border-right: 1px solid var(--cortex-line);
    background: var(--cortex-canvas);
    overflow: hidden;
    box-sizing: border-box;
    transition: width 180ms var(--cortex-ease-out);
  }
  .activity-rail.expanded {
    width: 172px;
  }
  .rail-group,
  .rail-bottom {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .rail-bottom {
    padding-top: 8px;
    border-top: 1px solid var(--cortex-line);
  }
  .rail-item {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    height: 34px;
    width: 100%;
    padding: 0 9px;
    border: 0;
    border-radius: var(--cortex-r-ctl);
    background: transparent;
    color: var(--cortex-text-2);
    text-decoration: none;
    font-family: var(--cortex-font-ui);
    font-size: var(--cortex-t-sm);
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
    box-sizing: border-box;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .rail-item:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .rail-item:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -2px;
  }
  .rail-item.active {
    background: var(--cortex-accent-tint);
    color: var(--cortex-text);
  }
  .rail-item.active::before {
    content: "";
    position: absolute;
    left: -6px;
    top: 7px;
    bottom: 7px;
    width: 2px;
    border-radius: 0 2px 2px 0;
    background: var(--cortex-accent);
  }
  .rail-icon {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    flex-shrink: 0;
  }
  .rail-item.active .rail-icon {
    color: var(--cortex-accent);
  }
  .rail-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    text-align: left;
  }
  .rail-count {
    flex-shrink: 0;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--cortex-surface-2);
    color: var(--cortex-text-2);
    font-size: var(--cortex-t-2xs);
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .live-dot {
    position: absolute;
    top: -1px;
    right: -2px;
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--cortex-ok);
    box-shadow: 0 0 0 1.5px var(--cortex-canvas);
  }
  .rail-toggle {
    color: var(--cortex-text-3);
  }
  @media (prefers-reduced-motion: reduce) {
    .activity-rail,
    .rail-item {
      transition: none;
    }
  }
</style>
