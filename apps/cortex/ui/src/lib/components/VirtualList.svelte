<script lang="ts" generics="T extends { readonly key: string }">
  /**
   * A long list that mounts only what is on screen (the math lives in
   * `lib/virtual-window.ts`). Items are measured as they mount, so rows that expand
   * keep the scroll height right; unmeasured ones use `estimate`. It follows the
   * nearest scrolling ancestor (or the page), exposes `aria-setsize` and
   * `aria-posinset` so assistive tech still hears the full count, and renders
   * every item whole below the window threshold (and on the server, a first screen).
   * Items stay in normal flow, so Tab order and focus inside mounted rows are native.
   */
  import type { Snippet } from "svelte";
  import { buildOffsets, computeWindow, shouldWindow, type VirtualRange } from "$lib/virtual-window.js";

  interface Props {
    items: readonly T[];
    /** Accessible name of the list. */
    label: string;
    /** Height in px assumed for an item until it is measured. */
    estimate?: number;
    /** Items mounted beyond the visible edge, each side. */
    overscan?: number;
    item: Snippet<[T, number]>;
  }
  const { items, label, estimate = 30, overscan = 8, item }: Props = $props();

  let host = $state<HTMLElement | null>(null);
  let scrollTop = $state(0);
  let viewport = $state(900);
  let rev = $state(0);
  const heights = new Map<string, number>();

  const windowed = $derived(shouldWindow(items.length));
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

<div bind:this={host} role="list" aria-label={label} class="vl" style:padding-top={windowed ? `${range.padTop}px` : undefined} style:padding-bottom={windowed ? `${range.padBottom}px` : undefined}>
  {#each shown as it, k (it.key)}
    <div role="listitem" class="vi" aria-setsize={items.length} aria-posinset={range.start + k + 1} use:measureItem={it.key}>
      {@render item(it, range.start + k)}
    </div>
  {/each}
</div>

<style>
  /* flow-root: a row's own bottom margin counts in its measured height. */
  .vi { display: flow-root; }
</style>
