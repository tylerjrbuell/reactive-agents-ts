<script lang="ts">
  /**
   * The text button the other components build on. `primary` is the solid accent fill, `ghost` has
   * no edge, `danger` colours the label. `icon` is an icon id (see `RaIcon`); extra attributes
   * (`aria-*`, `data-*`, attachments) pass through to the `<button>`.
   */
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";
  import RaIcon from "./RaIcon.svelte";
  import type { IconRegistry } from "./icons.js";

  interface Props extends Omit<HTMLButtonAttributes, "class" | "children"> {
    variant?: "default" | "primary" | "ghost" | "danger";
    size?: "sm" | "md";
    /** Leading icon id. */
    icon?: string | undefined;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    class?: string;
    children: Snippet;
  }

  const { variant = "default", size = "sm", icon, icons, type = "button", class: className = "", children, ...rest }: Props = $props();
</script>

<button {type} class="ra-btn {className}" data-ra-button data-variant={variant} data-size={size} {...rest}>
  {#if icon}<RaIcon name={icon} {icons} />{/if}
  {@render children()}
</button>

<style>
  .ra-btn {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    gap: 6px;
    border-radius: var(--ra-radius);
    border: 1px solid var(--ra-border-strong);
    background: var(--ra-surface);
    color: var(--ra-fg);
    font-family: var(--ra-font);
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color var(--ra-duration) ease-out;
  }
  [data-size="md"] { height: 32px; padding: 0 12px; font-size: var(--ra-text-sm); }
  [data-size="sm"] { height: 26px; padding: 0 8px; font-size: var(--ra-text-xs); }
  .ra-btn:hover { background: var(--ra-surface-raised); }
  [data-variant="primary"] { background: var(--ra-accent-fill); border-color: transparent; color: var(--ra-accent-fg); }
  [data-variant="primary"]:hover { background: var(--ra-accent-fill); filter: brightness(1.08); }
  [data-variant="ghost"] { background: transparent; border-color: transparent; color: var(--ra-fg-muted); }
  [data-variant="ghost"]:hover { color: var(--ra-fg); }
  [data-variant="danger"] { color: var(--ra-bad); }
  .ra-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .ra-btn:focus-visible { outline: 2px solid var(--ra-focus); outline-offset: 2px; }
</style>
