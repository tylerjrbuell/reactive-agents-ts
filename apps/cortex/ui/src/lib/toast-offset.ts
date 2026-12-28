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

/** Where the toast stack sits: pinned to the bottom or the top edge, left or right side, with the offset for that edge. */
export interface ToastPlacement {
  readonly side: "left" | "right";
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
 * Dock toasts (including multi-approval `"N approvals need you"` prompts) in the bottom-left
 * corner on Chat / Autonomics so they sit inside the left sidebar footprint and never occlude
 * the bottom-right assistant receipt, action buttons, composer, chat header, first user message,
 * or Inspector at 1280x720 or 1440x900. All other routes dock bottom-right.
 */
export function toastPlacementFor(pathname: string, _headerBottom: number | null = null): ToastPlacement {
  return {
    side: isChatOrAutonomicsRoute(pathname) ? "left" : "right",
    vertical: "bottom",
    top: HEADER_TOAST_TOP_PX,
    bottom: toastBottomFor(pathname),
  };
}

/** Gap between the toast stack and the composer or Inspector it clears, in px. */
export const TOAST_CLEARANCE_PX = 12;

/** At or below this viewport width the stack spans the screen (the Toaster's own mobile rule), so no anchoring. */
export const TOAST_MOBILE_MAX_PX = 640;

/** Minimum right edge (px) of a docked left sidebar (`ActivityRail` + sidebar) on desktop viewports. */
export const CHAT_SIDEBAR_MIN_RIGHT_PX = 220;

/** Left inset (px) when docking the toast stack inside the left sidebar footprint. */
export const CHAT_SIDEBAR_TOAST_LEFT_PX = 12;

/** Minimum width (px) of a toast card constrained to the left sidebar footprint. */
export const CHAT_SIDEBAR_TOAST_MIN_WIDTH_PX = 260;

/** Maximum width (px) of a toast card constrained to the left sidebar footprint. */
export const CHAT_SIDEBAR_TOAST_MAX_WIDTH_PX = 320;

/** Where the stack sits on chat: bottom-left inside the docked sidebar when visible, or above the composer on narrow viewports. */
export interface ToastAnchor {
  readonly side: "left" | "right";
  readonly bottom: number;
  readonly right: number | null;
  readonly left: number | null;
  readonly maxWidth: number | null;
}

/** Measured edges on chat, in viewport px. `null` means that element is not on screen. */
export interface ChatEdges {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly composerTop: number | null;
  readonly inspectorLeft: number | null;
  /** Right edge of the docked left sidebar (`ActivityRail` + sidebar) when visible on desktop. */
  readonly sidebarRight?: number | null;
}

/**
 * A sticky approval toast (such as `"N approvals need you"`) must never overlap the bottom-right
 * assistant chat receipt, turn action buttons, composer controls, or Inspector at 1280x720 or
 * 1440x900. When the left sidebar is docked on desktop (`sidebarRight >= 220`), pin the stack
 * bottom-left inside the sidebar footprint above the status bar. When the sidebar is hidden
 * (narrow desktop), keep it bottom-left lifted above the composer.
 */
export function chatToastAnchor(pathname: string, e: ChatEdges): ToastAnchor {
  const base = toastBottomFor(pathname);
  if (e.viewportWidth <= TOAST_MOBILE_MAX_PX) {
    return { side: "left", bottom: base, right: null, left: null, maxWidth: null };
  }
  const sidebarRight = e.sidebarRight ?? null;
  if (sidebarRight !== null && sidebarRight >= CHAT_SIDEBAR_MIN_RIGHT_PX) {
    const available = Math.floor(sidebarRight) - CHAT_SIDEBAR_TOAST_LEFT_PX - 4;
    const maxWidth = Math.min(
      CHAT_SIDEBAR_TOAST_MAX_WIDTH_PX,
      Math.max(CHAT_SIDEBAR_TOAST_MIN_WIDTH_PX, available),
    );
    return {
      side: "left",
      bottom: base,
      right: null,
      left: CHAT_SIDEBAR_TOAST_LEFT_PX,
      maxWidth,
    };
  }
  const bottom =
    e.composerTop !== null && e.composerTop > 0
      ? Math.max(base, Math.ceil(e.viewportHeight - e.composerTop) + TOAST_CLEARANCE_PX)
      : base;
  return { side: "left", bottom, right: null, left: null, maxWidth: null };
}
