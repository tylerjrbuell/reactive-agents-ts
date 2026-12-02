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

/** Gap from the viewport top on routes that stack toasts at the top, clearing the app header, in px. */
export const HEADER_TOAST_TOP_PX = 64;

/** Where the toast stack sits: pinned to the bottom or the top edge, with the offset for that edge. */
export interface ToastPlacement {
  readonly vertical: "top" | "bottom";
  /** Gap from the viewport top, used when `vertical` is `top`. */
  readonly top: number;
  /** Gap from the viewport bottom, used when `vertical` is `bottom`. */
  readonly bottom: number;
}

/**
 * Chat is bottom-heavy (composer, Send, quick bar), so its toasts go top-right under the header;
 * every other route keeps the bottom-right corner (Beacon lifted over its prompt bar).
 */
export function toastPlacementFor(pathname: string): ToastPlacement {
  const onChat = pathname === "/chat" || pathname.startsWith("/chat/") || pathname.startsWith("/chat?");
  return { vertical: onChat ? "top" : "bottom", top: HEADER_TOAST_TOP_PX, bottom: toastBottomFor(pathname) };
}
