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

/** Gap on Chat and Autonomics routes, clearing the bottom status bar while never covering top-right Inspector tabs. */
export const CHAT_TOAST_BOTTOM_PX = 40;

/** True on the chat and Autonomics routes, where the composer and Inspector live. */
export function isChatOrAutonomicsRoute(pathname: string): boolean {
  return (
    pathname === "/chat" ||
    pathname.startsWith("/chat/") ||
    pathname.startsWith("/chat?") ||
    pathname === "/autonomics" ||
    pathname.startsWith("/autonomics/") ||
    pathname.startsWith("/autonomics?")
  );
}

/** The stack's `bottom` in px for the current route. */
export function toastBottomFor(pathname: string): number {
  if (pathname === "/") return BEACON_TOAST_BOTTOM_PX;
  if (isChatOrAutonomicsRoute(pathname)) return CHAT_TOAST_BOTTOM_PX;
  return TOAST_BOTTOM_PX;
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
 * Dock toasts (including background `Approval needed` prompts) in the bottom-right corner
 * across all routes so the chat header and first user message are never occluded at 1280x720
 * or 1440x900. On Chat / Autonomics, `ToastContainer` lifts the stack above the composer and
 * shifts it left of any open Inspector via `chatToastAnchor` and `--cx-toast-right`.
 */
export function toastPlacementFor(pathname: string, _headerBottom: number | null = null): ToastPlacement {
  return {
    vertical: "bottom",
    top: HEADER_TOAST_TOP_PX,
    bottom: toastBottomFor(pathname),
  };
}

/** Gap between the toast stack and the composer or Inspector it clears, in px. */
export const TOAST_CLEARANCE_PX = 12;

/** At or below this viewport width the stack spans the screen (the Toaster's own mobile rule), so no anchoring. */
export const TOAST_MOBILE_MAX_PX = 640;

/** Where the stack sits on chat: `bottom` above the composer, `right` left of the open Inspector (`null` leaves the default). */
export interface ToastAnchor {
  readonly bottom: number;
  readonly right: number | null;
}

/** Measured edges on chat, in viewport px. `null` means that element is not on screen. */
export interface ChatEdges {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly composerTop: number | null;
  readonly inspectorLeft: number | null;
}

/**
 * A sticky approval toast must not hide what the user needs to answer it: the composer's chips and
 * Send, or the Inspector's rows. Lift the stack above the composer's top edge and slide it left of
 * the Inspector's left edge. Never lower than the route's default offset.
 */
export function chatToastAnchor(pathname: string, e: ChatEdges): ToastAnchor {
  const base = toastBottomFor(pathname);
  if (e.viewportWidth <= TOAST_MOBILE_MAX_PX) return { bottom: base, right: null };
  const bottom =
    e.composerTop !== null && e.composerTop > 0
      ? Math.max(base, Math.ceil(e.viewportHeight - e.composerTop) + TOAST_CLEARANCE_PX)
      : base;
  const right =
    e.inspectorLeft !== null && e.inspectorLeft > 0 && e.inspectorLeft < e.viewportWidth
      ? Math.ceil(e.viewportWidth - e.inspectorLeft) + TOAST_CLEARANCE_PX
      : null;
  return { bottom, right };
}
