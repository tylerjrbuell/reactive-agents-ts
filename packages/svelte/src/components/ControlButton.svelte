<script lang="ts">
  /**
   * Pause, Stop or Terminate of a live run. The framework only honours a control at the run's next
   * step, so after a click the button must say so at once: it reads "Pausing…" / "Stopping…" /
   * "Terminating…", refuses a repeat click, and Terminate stays the way out (ui-core
   * `controlDisabled` holds the rules). Pass the run's pending control (`pending`, from ui-core
   * `beginControl` and friends) and a click handler; the component owns no state and makes no request.
   *
   * Customise: `label` (idle text), `iconOnly` (idle shows only the icon; pending still shows the
   * text), `icon` snippet or the `icons` registry, `class`, and `escalation` (rendered while this
   * control is pending, for a "Terminate now" affordance). Hooks: `data-ra-control`, `data-pending`.
   */
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";
  import { controlDisabled, controlIdleLabel, controlLabel, type ControlKind } from "@reactive-agents/ui-core";
  import RaButton from "./RaButton.svelte";
  import RaIcon from "./RaIcon.svelte";
  import type { IconRegistry } from "./icons.js";

  interface Props extends Omit<HTMLButtonAttributes, "class" | "children" | "onclick" | "disabled"> {
    /** Which control this button is. */
    kind: ControlKind;
    /** The run's pending control, or `null` / absent when none is in flight. */
    pending?: ControlKind | null | undefined;
    /** Idle text; defaults to "Pause", "Stop" or "Terminate". */
    label?: string | undefined;
    /** Idle state shows only the icon (give it an `aria-label`). */
    iconOnly?: boolean;
    /** Icon id shown while idle (default: pause and stop have one, terminate none). The pending icon is `clock`. */
    icon?: string | undefined;
    /** Registry that wins over the one in context. */
    icons?: IconRegistry | undefined;
    variant?: "default" | "primary" | "ghost" | "danger";
    size?: "sm" | "md";
    /** Turn the button off on top of the pending rules (for example, no run to control). */
    disabled?: boolean;
    class?: string;
    onclick: () => void;
    /** Replaces the icon: receives the icon id. */
    iconSnippet?: Snippet<[string]>;
    /** Rendered after the button while this control is pending. */
    escalation?: Snippet;
  }

  const {
    kind,
    pending = null,
    label,
    iconOnly = false,
    icon,
    icons,
    variant = kind === "terminate" ? "danger" : "default",
    size = "sm",
    disabled = false,
    class: className = "",
    onclick,
    iconSnippet,
    escalation,
    ...rest
  }: Props = $props();

  const isPending = $derived(pending === kind);
  const idleIcon = $derived(icon ?? (kind === "pause" ? "pause" : kind === "stop" ? "stop" : undefined));
  const iconId = $derived(isPending ? "clock" : idleIcon);
  const text = $derived(isPending ? controlLabel(kind) : (label ?? controlIdleLabel(kind)));
  const showText = $derived(isPending || !iconOnly);
  const off = $derived(disabled || controlDisabled(kind, pending));
</script>

<RaButton {...rest} {variant} {size} class={className} disabled={off} aria-busy={isPending} data-ra-control={kind} data-pending={isPending ? "true" : undefined} {onclick}>
  {#if iconId}
    {#if iconSnippet}{@render iconSnippet(iconId)}{:else}<RaIcon name={iconId} {icons} />{/if}
  {/if}
  {#if showText}{text}{/if}
</RaButton>
{#if isPending && escalation}{@render escalation()}{/if}
