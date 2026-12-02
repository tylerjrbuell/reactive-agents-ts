/**
 * Toast clearance: the toast stack sits in the bottom-right corner and lifts
 * only when it would actually cover a registered element (Beacon's prompt bar,
 * the chat composer, the chat To-do dock). Each element registers its rect;
 * the stack lifts just above the topmost one whose horizontal span overlaps
 * the toast column, and stays in the corner otherwise.
 */
import { derived, writable, type Readable } from "svelte/store";

/** Gap between the viewport edge and the toast stack, in px. */
export const TOAST_EDGE_PX = 24;
/** Gap kept between a registered element's top edge and the stack, in px. */
export const TOAST_BAR_GAP_PX = 12;
/** Horizontal overlap (px) with the toast column that counts as a collision. */
export const TOAST_OVERLAP_PX = 8;
/** Widest toast card, matching the framework Toaster's `max-width`. */
const TOAST_MAX_WIDTH_PX = 360;
/** Narrowest toast card, matching the framework Toaster's `min-width`. */
const TOAST_MIN_WIDTH_PX = 280;

/** The viewport-relative box of an element that keeps the toasts clear of it. */
export interface ToastKeepClearRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

/** Viewport size in px. */
export interface ToastViewport {
  readonly width: number;
  readonly height: number;
}

/** Horizontal span the toast cards occupy (worst case: widest card), in viewport px. */
export function toastColumn(viewportWidth: number): { left: number; right: number } {
  const width = Math.max(TOAST_MIN_WIDTH_PX, Math.min(TOAST_MAX_WIDTH_PX, viewportWidth - 2 * TOAST_EDGE_PX));
  const right = viewportWidth - TOAST_EDGE_PX;
  return { left: right - width, right };
}

/**
 * The toast stack's `bottom` in px: the corner gap, or just above the topmost
 * element whose span overlaps the toast column by more than
 * `TOAST_OVERLAP_PX`. Non-finite rects are ignored.
 */
export function toastBottomPx(rects: Iterable<ToastKeepClearRect>, viewport: ToastViewport): number {
  const col = toastColumn(viewport.width);
  let bottom = TOAST_EDGE_PX;
  for (const r of rects) {
    if (![r.left, r.right, r.top].every(Number.isFinite)) continue;
    const overlap = Math.min(r.right, col.right) - Math.max(r.left, col.left);
    if (overlap <= TOAST_OVERLAP_PX) continue;
    const reach = viewport.height - r.top;
    if (reach <= 0) continue;
    bottom = Math.max(bottom, Math.ceil(reach) + TOAST_BAR_GAP_PX);
  }
  return bottom;
}

const rects = writable<ReadonlyMap<symbol, ToastKeepClearRect>>(new Map());
const viewport = writable<ToastViewport>({ width: 1280, height: 800 });

/** Set (or with `null` clear) one element's rect. */
export function setToastClearance(key: symbol, rect: ToastKeepClearRect | null): void {
  rects.update((m) => {
    const next = new Map(m);
    if (rect === null) next.delete(key);
    else next.set(key, rect);
    return next;
  });
}

/** Record the viewport size the column is computed against. */
export function setToastViewport(next: ToastViewport): void {
  viewport.update((v) => (v.width === next.width && v.height === next.height ? v : next));
}

/** The toast stack's `bottom` in px, from every registered element. */
export const toastBottom: Readable<number> = derived([rects, viewport], ([m, vp]) => toastBottomPx(m.values(), vp));

/**
 * Svelte action for an element the toasts must not cover: keeps its rect
 * registered while mounted (re-measured on element resize, window resize and
 * any scroll) and releases it on destroy. Optional `visibleSelector`: a
 * descendant whose rect is used instead of the node's.
 */
export function toastKeepClear(node: HTMLElement, visibleSelector?: string): { destroy: () => void } {
  const key = Symbol("toast-clearance");
  const measure = () => {
    // A full-width wrapper can be wider than the card it holds; `visibleSelector` measures the card.
    const r = (visibleSelector ? node.querySelector(visibleSelector) : null)?.getBoundingClientRect() ?? node.getBoundingClientRect();
    setToastViewport({ width: window.innerWidth, height: window.innerHeight });
    setToastClearance(key, { left: r.left, right: r.right, top: r.top });
  };
  measure();
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
  ro?.observe(node);
  window.addEventListener("resize", measure);
  window.addEventListener("scroll", measure, true);
  return {
    destroy() {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      setToastClearance(key, null);
    },
  };
}
