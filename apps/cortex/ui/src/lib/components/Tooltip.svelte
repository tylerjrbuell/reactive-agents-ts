<script lang="ts">
  /**
   * Wraps content in an inline span that carries the tooltip: the framework's `Tooltip`
   * (`@reactive-agents/svelte/components`) gated by Settings, Appearance "Hover tooltips".
   * Prefer `use:tooltip` (`lib/actions/tooltip.ts`) directly on the control; use this wrapper when
   * the target is a component that does not take a tooltip prop.
   */
  import type { Snippet } from "svelte";
  import { Tooltip } from "@reactive-agents/svelte/components";
  import { settings } from "$lib/stores/settings.js";

  interface Props {
    /** Tooltip body; empty string hides the bubble. */
    text: string;
    /** Preferred side; flips when there is not enough room. */
    placement?: "top" | "bottom";
    /** Extra classes on the trigger wrapper (width, flex, etc.). */
    class?: string;
    /** When true, never open. */
    disabled?: boolean;
    children: Snippet;
  }

  const { text, placement = "top", class: className = "", disabled = false, children }: Props = $props();
  const enabled = (): boolean => settings.get().tooltipsEnabled !== false;
</script>

<Tooltip {text} {placement} {disabled} {enabled} class={className}>
  {@render children()}
</Tooltip>
