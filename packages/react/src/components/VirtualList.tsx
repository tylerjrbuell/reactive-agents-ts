import * as React from "react";
import { buildOffsets, computeWindow, scrollDeltaForIndex, shouldWindow, type ScrollAlign, type VirtualRange } from "@reactive-agents/ui-core";

/** Imperative handle of a {@link VirtualList} (pass `listRef`). */
export interface VirtualListHandle {
  /** Bring row `index` into view. `align` defaults to `nearest` (no move when it is already visible). */
  scrollToIndex(index: number, align?: ScrollAlign): void;
}

/** Props of {@link VirtualList}. */
export interface VirtualListProps<T extends { readonly key: string }> {
  readonly items: readonly T[];
  /** Accessible name of the list. */
  readonly label: string;
  /** Height in px assumed for an item until it is measured. */
  readonly estimate?: number;
  /** Items mounted beyond the visible edge, each side. */
  readonly overscan?: number;
  /** Lists shorter than this render whole (default 120). */
  readonly threshold?: number | undefined;
  readonly className?: string;
  /** Renders one row: `(item, index)`. */
  readonly item: (item: T, index: number) => React.ReactNode;
  /** Receives the handle for `scrollToIndex`. */
  readonly listRef?: React.Ref<VirtualListHandle>;
}

function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/**
 * A long list that mounts only what is on screen (the math is ui-core `computeWindow`). Items are
 * measured as they mount, so rows that expand keep the scroll height right; unmeasured ones use
 * `estimate`. It follows the nearest scrolling ancestor (or the page), exposes `aria-setsize` and
 * `aria-posinset` so assistive tech still hears the full count, and renders every item whole below
 * the window threshold (and on the server, a first screen). Items stay in normal flow, so Tab order
 * and focus inside mounted rows are native.
 *
 * Items need a stable `key`. Pass `listRef` and call `scrollToIndex(i)` to bring a row into view.
 * Hooks: `className`, `data-ra-virtual-list`, and `data-ra-virtual-item` on each row wrapper.
 */
export function VirtualList<T extends { readonly key: string }>({ items, label, estimate = 30, overscan = 8, threshold, className = "", item, listRef }: VirtualListProps<T>): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = React.useState(0);
  const [viewport, setViewport] = React.useState(900);
  const [rev, setRev] = React.useState(0);
  const heights = React.useRef(new Map<string, number>());

  const windowed = shouldWindow(items.length, threshold);
  const offsets = React.useMemo(() => {
    void rev;
    return buildOffsets(items.length, (i) => heights.current.get(items[i]?.key ?? "") ?? estimate);
  }, [items, rev, estimate]);
  const range: VirtualRange = windowed ? computeWindow(offsets, scrollTop, viewport, overscan) : { start: 0, end: items.length, padTop: 0, padBottom: 0, total: 0 };
  const shown = items.slice(range.start, range.end);

  React.useImperativeHandle(
    listRef,
    () => ({
      scrollToIndex(index, align = "nearest") {
        const host = hostRef.current;
        if (!host) return;
        if (!windowed) {
          host.children[index]?.scrollIntoView({ block: align === "nearest" ? "nearest" : align });
          return;
        }
        const scroller = scrollerOf(host);
        const top = scroller ? scroller.getBoundingClientRect().top : 0;
        const h = scroller ? scroller.clientHeight : window.innerHeight;
        const above = top - host.getBoundingClientRect().top;
        const delta = scrollDeltaForIndex(offsets, index, above, h, align);
        if (delta === 0) return;
        if (scroller) scroller.scrollBy({ top: delta });
        else window.scrollBy({ top: delta });
      },
    }),
    [windowed, offsets],
  );

  // Follow the scroller (rAF-throttled, passive) once the list is long enough to window.
  React.useEffect(() => {
    const el = hostRef.current;
    if (!el || !windowed) return;
    let scroller = scrollerOf(el);
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      scroller = scrollerOf(el) ?? scroller;
      const top = scroller ? scroller.getBoundingClientRect().top : 0;
      const h = scroller ? scroller.clientHeight : window.innerHeight;
      setScrollTop(top - el.getBoundingClientRect().top);
      setViewport(h);
    };
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const target: HTMLElement | Window = scroller ?? window;
    target.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      target.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [windowed]);

  // One shared observer: a mounted item reports its real height; changes rebuild offsets once per frame.
  const observer = React.useRef<ResizeObserver | null>(null);
  const flush = React.useRef(0);
  React.useEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = null;
      if (flush.current) cancelAnimationFrame(flush.current);
    },
    [],
  );
  const observeItem = React.useCallback(
    (node: HTMLDivElement, key: string): (() => void) => {
      if (typeof ResizeObserver === "undefined") return () => {};
      observer.current ??= new ResizeObserver((entries) => {
        let changed = false;
        for (const e of entries) {
          const target = e.target;
          if (!(target instanceof HTMLElement)) continue;
          const k = target.dataset.vkey;
          if (k === undefined) continue;
          const h = target.offsetHeight;
          if (h > 0 && heights.current.get(k) !== h) {
            heights.current.set(k, h);
            changed = true;
          }
        }
        if (changed && !flush.current) {
          flush.current = requestAnimationFrame(() => {
            flush.current = 0;
            setRev((r) => r + 1);
          });
        }
      });
      node.dataset.vkey = key;
      const ro = observer.current;
      ro.observe(node);
      return () => ro.unobserve(node);
    },
    [],
  );

  return (
    <div
      ref={hostRef}
      role="list"
      aria-label={label}
      className={`ra-vl ${className}`.trim()}
      data-ra-virtual-list=""
      style={windowed ? { paddingTop: `${range.padTop}px`, paddingBottom: `${range.padBottom}px` } : undefined}
    >
      {shown.map((it, k) => (
        <MeasuredItem key={it.key} itemKey={it.key} setSize={items.length} position={range.start + k + 1} observe={observeItem}>
          {item(it, range.start + k)}
        </MeasuredItem>
      ))}
    </div>
  );
}

interface MeasuredItemProps {
  readonly itemKey: string;
  readonly setSize: number;
  readonly position: number;
  readonly observe: (node: HTMLDivElement, key: string) => () => void;
  readonly children?: React.ReactNode;
}

/** One row wrapper: reports its height to the list's shared observer while mounted. */
function MeasuredItem({ itemKey, setSize, position, observe, children }: MeasuredItemProps): React.ReactElement {
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => (ref.current ? observe(ref.current, itemKey) : undefined), [observe, itemKey]);
  return (
    <div ref={ref} role="listitem" className="ra-vi" data-ra-virtual-item="" aria-setsize={setSize} aria-posinset={position}>
      {children}
    </div>
  );
}
