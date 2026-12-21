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

/** Gap between the chat header's bottom edge and the top toast, in px. */
export const CHAT_HEADER_TOAST_GAP_PX = 10;

/** Top offset on chat before the header is measured: clears the app nav plus a one-row chat header (bottom ~105px). */
export const CHAT_HEADER_FALLBACK_TOP_PX = 116;

/**
 * The top toast's offset on chat: a gap under the chat header's measured bottom edge (the usage meter,
 * Export and Trace live in it, and it grows taller when it wraps on a narrow screen). `null` or a
 * non-positive value (not measured yet) uses the fixed fallback.
 */
export function toastTopBelowHeader(headerBottom: number | null): number {
  if (headerBottom === null || !(headerBottom > 0)) return CHAT_HEADER_FALLBACK_TOP_PX;
  return Math.ceil(headerBottom) + CHAT_HEADER_TOAST_GAP_PX;
}

/**
 * Chat and Autonomic Home Chat are bottom-heavy (composer, Send, quick bar), so
 * their toasts go top-right just under the chat/workspace header (`headerBottom`,
 * measured by the container); every other route keeps the bottom-right corner
 * (Beacon lifted over its prompt bar).
 */
export function toastPlacementFor(pathname: string, headerBottom: number | null = null): ToastPlacement {
  const onTopRightChat =
    pathname === "/chat" ||
    pathname.startsWith("/chat/") ||
    pathname.startsWith("/chat?") ||
    pathname === "/autonomics" ||
    pathname.startsWith("/autonomics/") ||
    pathname.startsWith("/autonomics?");
  return {
    vertical: onTopRightChat ? "top" : "bottom",
    top: onTopRightChat ? toastTopBelowHeader(headerBottom) : HEADER_TOAST_TOP_PX,
    bottom: toastBottomFor(pathname),
  };
}
