import * as React from "react";
import { controlDisabled, controlIdleLabel, controlLabel, type ControlKind, type IconRegistry } from "@reactive-agents/ui-core";
import { RaButton } from "./RaButton.js";
import { RaIcon } from "./icons.js";

/** Props of {@link ControlButton}. */
export interface ControlButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className" | "children" | "onClick" | "disabled"> {
  /** Which control this button is. */
  readonly kind: ControlKind;
  /** The run's pending control, or `null` / absent when none is in flight. */
  readonly pending?: ControlKind | null | undefined;
  /** Idle text; defaults to "Pause", "Stop" or "Terminate". */
  readonly label?: string | undefined;
  /** Idle state shows only the icon (give it an `aria-label`). */
  readonly iconOnly?: boolean;
  /** Icon id shown while idle (default: pause and stop have one, terminate none). The pending icon is `clock`. */
  readonly icon?: string | undefined;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly variant?: "default" | "primary" | "ghost" | "danger";
  readonly size?: "sm" | "md";
  /** Turn the button off on top of the pending rules (for example, no run to control). */
  readonly disabled?: boolean;
  readonly className?: string;
  readonly onClick: () => void;
  /** Replaces the icon: receives the icon id. */
  readonly iconSnippet?: (id: string) => React.ReactNode;
  /** Rendered after the button while this control is pending (a "Terminate now" affordance). */
  readonly escalation?: React.ReactNode;
}

/**
 * Pause, Stop or Terminate of a live run. The framework only honours a control at the run's next
 * step, so after a click the button must say so at once: it reads "Pausing…" / "Stopping…" /
 * "Terminating…", refuses a repeat click, and Terminate stays the way out (ui-core
 * `controlDisabled` holds the rules). Pass the run's pending control (`pending`, from ui-core
 * `beginControl` and friends) and a click handler; the component owns no state and makes no request.
 *
 * Hooks: `data-ra-control`, `data-pending`.
 */
export function ControlButton({
  kind,
  pending = null,
  label,
  iconOnly = false,
  icon,
  icons,
  variant = kind === "terminate" ? "danger" : "default",
  size = "sm",
  disabled = false,
  className = "",
  onClick,
  iconSnippet,
  escalation,
  ...rest
}: ControlButtonProps): React.ReactElement {
  const isPending = pending === kind;
  const idleIcon = icon ?? (kind === "pause" ? "pause" : kind === "stop" ? "stop" : undefined);
  const iconId = isPending ? "clock" : idleIcon;
  const text = isPending ? controlLabel(kind) : (label ?? controlIdleLabel(kind));
  const showText = isPending || !iconOnly;
  const off = disabled || controlDisabled(kind, pending);
  return (
    <>
      <RaButton
        {...rest}
        variant={variant}
        size={size}
        className={className}
        disabled={off}
        aria-busy={isPending}
        data-ra-control={kind}
        data-pending={isPending ? "true" : undefined}
        onClick={onClick}
      >
        {iconId ? (iconSnippet ? iconSnippet(iconId) : <RaIcon name={iconId} icons={icons} />) : null}
        {showText ? text : null}
      </RaButton>
      {isPending && escalation ? escalation : null}
    </>
  );
}
