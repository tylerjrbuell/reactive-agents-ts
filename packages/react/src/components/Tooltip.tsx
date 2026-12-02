import * as React from "react";
import { attachTooltip, type TooltipActionParam, type TooltipHandle } from "@reactive-agents/ui-core";

export type { TooltipActionParam, TooltipOptions } from "@reactive-agents/ui-core";

/**
 * The shared tooltip as a ref callback: `<button ref={useTooltip("Delete run")} />`, in place of a
 * native `title=` (which ignores the theme, the type scale and keyboard focus). Hover opens it
 * after a short delay, keyboard focus (`:focus-visible`) opens it at once, and Escape, a press,
 * scroll, resize or leaving the trigger close it. Touch never opens it. The bubble is one shared
 * element on `<body>` styled by `.ra-tip` in `styles.css`. Pass `null`, `undefined` or `false` for
 * no tooltip. Merge with another ref yourself when the element needs both.
 */
export function useTooltip<T extends HTMLElement = HTMLElement>(param: TooltipActionParam): React.RefCallback<T> {
  const handle = React.useRef<TooltipHandle | null>(null);
  const latest = React.useRef(param);
  latest.current = param;
  React.useEffect(() => {
    handle.current?.update(param);
  });
  return React.useCallback((node: T | null) => {
    handle.current?.destroy();
    handle.current = node ? attachTooltip(node, latest.current) : null;
  }, []);
}

/** Props of {@link Tooltip}. */
export interface TooltipProps {
  /** Tooltip body; empty string hides the bubble. */
  readonly text: string;
  /** Preferred side; flips when there is not enough room. */
  readonly placement?: "top" | "bottom";
  /** The host's on/off switch (a user setting): a boolean, or a function read when it would open. Default on. */
  readonly enabled?: boolean | (() => boolean);
  /** When true, never open. */
  readonly disabled?: boolean;
  /** Extra classes on the trigger wrapper (width, flex, etc.). */
  readonly className?: string;
  readonly children?: React.ReactNode;
}

/**
 * Wraps content in an inline span that carries the tooltip. Prefer {@link useTooltip} directly on a
 * control; use this wrapper when the target is a component that takes no ref. While open the bubble
 * describes the wrapped control (`aria-describedby`). Hook: `data-ra-tooltip-trigger`.
 */
export function Tooltip({ text, placement = "top", enabled = true, disabled = false, className = "", children }: TooltipProps): React.ReactElement {
  const ref = useTooltip<HTMLSpanElement>({ text, placement, disabled, enabled });
  return (
    <span ref={ref} className={`ra-tooltip-trigger ${className}`.trim()} data-ra-tooltip-trigger="">
      {children}
    </span>
  );
}
