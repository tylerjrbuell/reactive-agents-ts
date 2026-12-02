/**
 * Where the toast stack sits above the viewport bottom, by route. Toasts are transient, so the
 * stack stays in the corner and may briefly overlap content (the standard convention; Sonner's
 * `offset`). The one exception is a route whose persistent bottom bar holds an action a toast
 * would hide: Beacon's prompt bar, whose Run button is at the right edge.
 */

/** Default gap between the viewport bottom and the stack, in px. */
export const TOAST_BOTTOM_PX = 24;

/** Gap on Beacon (`/`), clearing the prompt bar and its Run button, in px. */
export const BEACON_TOAST_BOTTOM_PX = 96;

/** The stack's `bottom` in px for the current route. */
export function toastBottomFor(pathname: string): number {
  return pathname === "/" ? BEACON_TOAST_BOTTOM_PX : TOAST_BOTTOM_PX;
}
