<script lang="ts">
  /**
   * Compact empty state for ledger tables, inbox views, and side inspectors:
   * an optional icon, a plain-language one-line explanation, and an optional
   * primary action slot. Use `EmptyState` for page-level hero moments.
   */
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";
  import type { IconName } from "../../icons.js";

  interface Props {
    icon?: IconName;
    title?: string;
    message: string;
    compact?: boolean;
    action?: Snippet;
    class?: string;
  }

  let {
    icon,
    title,
    message,
    compact = false,
    action,
    class: className = "",
  }: Props = $props();
</script>

<div class="cx-ledger-empty {className}" class:cx-ledger-empty-compact={compact} role="status">
  {#if icon}
    <span class="cx-ledger-empty-icon" aria-hidden="true">
      <Icon name={icon} size={compact ? "sm" : "md"} />
    </span>
  {/if}
  <div class="cx-ledger-empty-copy">
    {#if title}
      <p class="cx-ledger-empty-title">{title}</p>
    {/if}
    <p class="cx-ledger-empty-msg">{message}</p>
  </div>
  {#if action}
    <div class="cx-ledger-empty-act">{@render action()}</div>
  {/if}
</div>

<style>
  .cx-ledger-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 36px 20px;
    border: 1px solid var(--cortex-line);
    border-radius: var(--cortex-r-card);
    background: var(--cortex-surface-1);
    text-align: center;
    color: var(--cortex-text-2);
  }
  .cx-ledger-empty-compact {
    align-items: flex-start;
    padding: 12px 4px;
    border: 0;
    background: transparent;
    text-align: left;
  }
  .cx-ledger-empty-icon {
    display: inline-flex;
    color: var(--cortex-text-3);
  }
  .cx-ledger-empty-copy {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 54ch;
  }
  .cx-ledger-empty-title {
    margin: 0;
    font-size: var(--cortex-t-sm);
    font-weight: 600;
    color: var(--cortex-text);
  }
  .cx-ledger-empty-msg {
    margin: 0;
    font-size: var(--cortex-t-xs);
    line-height: var(--cortex-lh-ui);
    color: var(--cortex-text-2);
  }
  .cx-ledger-empty-act {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    margin-top: 2px;
  }
  .cx-ledger-empty-compact .cx-ledger-empty-act {
    justify-content: flex-start;
  }
</style>
