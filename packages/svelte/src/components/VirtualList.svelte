<script lang="ts" module>
  import type { Snippet } from "svelte";

  /** Props of `VirtualList`. */
  export interface VirtualListProps<T extends { readonly key: string }> {
    items: readonly T[];
    /** Accessible name of the list. */
    label: string;
    /** Height in px assumed for an item until it is measured. */
    estimate?: number;
    /** Items mounted beyond the visible edge, each side. */
    overscan?: number;
    /** Lists shorter than this render whole (default 120). */
    threshold?: number | undefined;
    class?: string;
    item: Snippet<[T, number]>;
  }
</script>

<script lang="ts" generics="T extends { readonly key: string }">
  /**
   * A long list that mounts only what is on screen (the math is ui-core `computeWindow`). Items
   * are measured as they mount, so rows that expand keep the scroll height right; unmeasured ones
   * use `estimate`. It follows the nearest scrolling ancestor (or the page), exposes `aria-setsize`
   * and `aria-posinset` so assistive tech still hears the full count, and renders every item whole
   * below the window threshold (and on the server, a first screen). Items stay in normal flow, so
   * Tab order and focus inside mounted rows are native.
   *
   * Items need a stable `key`. `item` is the row snippet `(item, index)`. Call `scrollToIndex(i)`
   * on a bound instance to bring a row into view (a windowed list scrolls its scroller; a short
   * list scrolls the row itself). Style hooks: `class`, `data-ra-virtual-list`, and
   * `data-ra-virtual-item` on each row wrapper.
   */
  import { buildOffsets, computeWindow, scrollDeltaForIndex, shouldWindow, type ScrollAlign, type VirtualRange } from "@reactive-agents/ui-core";

  const { items, label, estimate = 30, overscan = 8, threshold, class: className = "", item }: VirtualListProps<T> = $props();

  let host = $state<HTMLElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(900);
  let rev = $state(0);
  const heights = new Map<string, number>();

  const windowed = $derived(shouldWindow(items.length, threshold));
  const offsets = $derived.by(() => {
    void rev;
    return buildOffsets(items.length, (i) => heights.get(items[i]?.key ?? "") ?? estimate);
  });
  const range = $derived<VirtualRange>(
    windowed ? computeWindow(offsets, scrollTop, viewport, overscan) : { start: 0, end: items.length, padTop: 0, padBottom: 0, total: 0 },
  );
  const shown = $derived(items.slice(range.start, range.end));

  function scrollerOf(el: HTMLElement): HTMLElement | null {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
    }
    return null;
  }

  /** Bring row `index` into view. `align` defaults to `nearest` (no move when it is already visible). */
  export function scrollToIndex(index: number, align: ScrollAlign = "nearest"): void {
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
  }

  // Follow the scroller (rAF-throttled, passive) once the list is long enough to window.
  $effect(() => {
    if (!host || !windowed) return;
    const el = host;
    let scroller = scrollerOf(el);
    let frame = 0;
    const measure = () => {
      frame = 0;
      scroller = scrollerOf(el) ?? scroller;
      const top = scroller ? scroller.getBoundingClientRect().top : 0;
      const h = scroller ? scroller.clientHeight : window.innerHeight;
      scrollTop = top - el.getBoundingClientRect().top;
      viewport = h;
    };
    const schedule = () => {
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
  });

  // One shared observer: a mounted item reports its real height; changes rebuild offsets once per frame.
  let flush = 0;
  let observer: ResizeObserver | null = null;
  function measureItem(node: HTMLElement, key: string) {
    if (typeof ResizeObserver === "undefined") return {};
    observer ??= new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        const k = (e.target as HTMLElement).dataset.vkey;
        if (k === undefined) continue;
        const h = (e.target as HTMLElement).offsetHeight;
        if (h > 0 && heights.get(k) !== h) {
          heights.set(k, h);
          changed = true;
        }
      }
      if (changed && !flush) flush = requestAnimationFrame(() => ((flush = 0), rev++));
    });
    node.dataset.vkey = key;
    observer.observe(node);
    return {
      update(next: string) {
        node.dataset.vkey = next;
      },
      destroy() {
        observer?.unobserve(node);
      },
    };
  }
</script>

<div
  bind:this={host}
  role="list"
  aria-label={label}
  class="ra-vl {className}"
  data-ra-virtual-list
  style:padding-top={windowed ? `${range.padTop}px` : undefined}
  style:padding-bottom={windowed ? `${range.padBottom}px` : undefined}
>
  {#each shown as it, k (it.key)}
    <div role="listitem" class="ra-vi" data-ra-virtual-item aria-setsize={items.length} aria-posinset={range.start + k + 1} use:measureItem={it.key}>
      {@render item(it, range.start + k)}
    </div>
  {/each}
</div>

<style>
  /* flow-root: a row's own bottom margin counts in its measured height. */
  .ra-vi { display: flow-root; }
</style>
