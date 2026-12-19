<script lang="ts">
  /**
   * Collapsible inspector section with a title, optional count pill, and crisp
   * 1px hairline separating the header from its content. Keeps dense sidebars
   * scannable without adding nested card chrome.
   */
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  type CountTone = "neutral" | "warn" | "accent" | "ok" | "bad";

  interface Props {
    title: string;
    count?: number | string;
    countTone?: CountTone;
    open?: boolean;
    collapsible?: boolean;
    ariaLabel?: string;
    class?: string;
    children: Snippet;
  }

  let {
    title,
    count,
    countTone = "neutral",
    open = $bindable(true),
    collapsible = true,
    ariaLabel,
    class: className = "",
    children,
  }: Props = $props();
</script>

<section class="cx-ins-sec {className}" aria-label={ariaLabel ?? title}>
  {#if collapsible}
    <button
      type="button"
      class="cx-ins-sec-head cx-ins-sec-toggle"
      aria-expanded={open}
      onclick={() => (open = !open)}
    >
      <span class="cx-ins-sec-left">
        <span class="cx-ins-sec-chevron" class:open aria-hidden="true">
          <Icon name="chevron" size="sm" />
        </span>
        <span class="cx-ins-sec-title">{title}</span>
      </span>
      {#if count !== undefined && count !== ""}
        <span class="cx-ins-sec-count cx-ins-sec-count-{countTone}" data-tone={countTone}>
          {count}
        </span>
      {/if}
    </button>
  {:else}
    <div class="cx-ins-sec-head">
      <span class="cx-ins-sec-title">{title}</span>
      {#if count !== undefined && count !== ""}
        <span class="cx-ins-sec-count cx-ins-sec-count-{countTone}" data-tone={countTone}>
          {count}
        </span>
      {/if}
    </div>
  {/if}
  {#if open}
    <div class="cx-ins-sec-body">{@render children()}</div>
  {/if}
</section>

<style>
  .cx-ins-sec {
    display: flex;
    flex-direction: column;
  }
  .cx-ins-sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 5px 2px 6px;
    border: 0;
    border-bottom: 1px solid var(--cortex-line);
    background: transparent;
    color: var(--cortex-text-2);
    font-family: var(--cortex-font-ui);
    text-align: left;
    box-sizing: border-box;
  }
  .cx-ins-sec-toggle {
    cursor: pointer;
    border-radius: 4px 4px 0 0;
    transition: background var(--cortex-d-fast) ease, color var(--cortex-d-fast) ease;
  }
  .cx-ins-sec-toggle:hover {
    background: var(--cortex-surface-2);
    color: var(--cortex-text);
  }
  .cx-ins-sec-toggle:focus-visible {
    outline: 2px solid var(--cortex-focus);
    outline-offset: -1px;
  }
  .cx-ins-sec-left {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .cx-ins-sec-chevron {
    display: inline-flex;
    color: var(--cortex-text-3);
    transition: transform var(--cortex-d-fast) ease;
  }
  .cx-ins-sec-chevron.open {
    transform: rotate(90deg);
  }
  .cx-ins-sec-title {
    font-size: var(--cortex-t-xs);
    font-weight: 600;
    color: inherit;
    white-space: nowrap;
  }
  .cx-ins-sec-count {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 6px;
    border-radius: var(--cortex-r-chip);
    font-family: var(--cortex-font-data);
    font-variant-numeric: tabular-nums;
    font-size: var(--cortex-t-2xs);
    font-weight: 500;
    color: var(--cortex-text-3);
    background: var(--cortex-surface-2);
    white-space: nowrap;
  }
  .cx-ins-sec-count-warn {
    color: var(--cortex-warn);
    background: var(--cortex-warn-tint);
    font-weight: 600;
  }
  .cx-ins-sec-count-accent {
    color: var(--cortex-accent);
    background: var(--cortex-accent-tint);
  }
  .cx-ins-sec-count-ok {
    color: var(--cortex-ok);
    background: var(--cortex-ok-tint);
  }
  .cx-ins-sec-count-bad {
    color: var(--cortex-bad);
    background: var(--cortex-bad-tint);
  }
  .cx-ins-sec-body {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 6px;
  }
  @media (prefers-reduced-motion: reduce) {
    .cx-ins-sec-toggle,
    .cx-ins-sec-chevron {
      transition: none;
    }
  }
</style>
