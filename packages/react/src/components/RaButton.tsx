import * as React from "react";
import type { IconRegistry } from "@reactive-agents/ui-core";
import { RaIcon } from "./icons.js";

/** Props of {@link RaButton}. Extra attributes (`aria-*`, `data-*`, handlers) pass through to the `<button>`. */
export interface RaButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className"> {
  readonly variant?: "default" | "primary" | "ghost" | "danger";
  readonly size?: "sm" | "md";
  /** Leading icon id (see `RaIcon`). */
  readonly icon?: string | undefined;
  /** Registry that wins over the one in context. */
  readonly icons?: IconRegistry | undefined;
  readonly className?: string;
}

/**
 * The text button the other blocks build on. `primary` is the solid accent fill, `ghost` has no
 * edge, `danger` colours the label. Hooks: `data-ra-button`, `data-variant`, `data-size`.
 */
export const RaButton = React.forwardRef<HTMLButtonElement, RaButtonProps>(function RaButton(
  { variant = "default", size = "sm", icon, icons, type = "button", className = "", children, ...rest },
  ref,
) {
  return (
    <button ref={ref} type={type} className={`ra-btn ${className}`.trim()} data-ra-button="" data-variant={variant} data-size={size} {...rest}>
      {icon ? <RaIcon name={icon} icons={icons} /> : null}
      {children}
    </button>
  );
});
