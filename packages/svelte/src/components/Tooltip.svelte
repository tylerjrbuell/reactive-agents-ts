<script lang="ts">
  /**
   * Wraps content in an inline span that carries the tooltip (`use:tooltip`). Prefer the action
   * directly on a control; use this wrapper when the target is a component that takes no tooltip
   * prop. Hover (after a short delay), keyboard focus, Escape and scroll behave as the action
   * does; while open the bubble describes the wrapped control (`aria-describedby`). The bubble is
   * one shared element on `<body>` styled by `.ra-tip` in `styles.css`.
   */
  import type { Snippet } from "svelte";
  import { tooltip } from "./tooltip.js";

  interface Props {
    /** Tooltip body; empty string hides the bubble. */
    text: string;
    /** Preferred side; flips when there is not enough room. */
    placement?: "top" | "bottom";
    /** The host's on/off switch (a user setting): a boolean, or a function read when it would open. Default on. */
    enabled?: boolean | (() => boolean);
    /** When true, never open. */
    disabled?: boolean;
    /** Extra classes on the trigger wrapper (width, flex, etc.). */
    class?: string;
    children: Snippet;
  }

  const { text, placement = "top", enabled = true, disabled = false, class: className = "", children }: Props = $props();
</script>

<span class="ra-tooltip-trigger {className}" data-ra-tooltip-trigger use:tooltip={{ text, placement, disabled, enabled }}>
  {@render children()}
</span>

<style>
  .ra-tooltip-trigger {
    position: relative;
    display: inline-flex;
    max-width: 100%;
    vertical-align: middle;
  }
</style>
