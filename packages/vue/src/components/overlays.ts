/**
 * Floating and long-list blocks: `VirtualList` and `Toaster` (plus the toast queue helpers).
 */
import { defineComponent, h, inject, onBeforeUnmount, onMounted, onUpdated, provide, ref, TransitionGroup, type PropType, type VNode } from "vue";
import {
  buildOffsets,
  computeWindow,
  createPauseGate,
  createToastQueue,
  scrollDeltaForIndex,
  shouldWindow,
  visibleToasts,
  type ScrollAlign,
  type Toast,
  type ToastButton,
  type ToastQueue,
  type ToastQueueOptions,
  type VirtualRange,
} from "@reactive-agents/ui-core";
import type { IconRegistry } from "./icons.js";
import { RaButton, RaIcon } from "./primitives.js";
import { useStoreRef } from "./utils.js";

/** An item of a {@link VirtualList}: anything with a stable `key`. */
export interface VirtualListItem {
  readonly key: string;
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
 * the window threshold (and on the server, a first screen). Items stay in normal flow, so Tab
 * order and focus inside mounted rows are native.
 *
 * Items need a stable `key`. The `item` slot is the row: it receives `{ item, index }`. Call
 * `scrollToIndex(i)` on a template ref to bring a row into view (a windowed list scrolls its
 * scroller; a short list scrolls the row itself). Style hooks: `class`, `data-ra-virtual-list`, and
 * `data-ra-virtual-item` on each row wrapper.
 */
export const VirtualList = defineComponent({
  name: "RaVirtualList",
  props: {
    items: { type: Array as PropType<readonly VirtualListItem[]>, required: true },
    /** Accessible name of the list. */
    label: { type: String, required: true },
    /** Height in px assumed for an item until it is measured. */
    estimate: { type: Number, default: 30 },
    /** Items mounted beyond the visible edge, each side. */
    overscan: { type: Number, default: 8 },
    /** Lists shorter than this render whole (default 120). */
    threshold: { type: Number, default: undefined },
  },
  setup(props, { slots, expose }) {
    const host = ref<HTMLElement | null>(null);
    const scrollTop = ref(0);
    const viewport = ref(900);
    const rev = ref(0);
    const heights = new Map<string, number>();
    const watched = new Set<HTMLElement>();
    let observer: ResizeObserver | null = null;
    let flush = 0;

    const windowed = (): boolean => shouldWindow(props.items.length, props.threshold);
    const offsetsNow = (): Float64Array => {
      void rev.value;
      return buildOffsets(props.items.length, (i) => heights.get(props.items[i]?.key ?? "") ?? props.estimate);
    };

    /** Bring row `index` into view. `align` defaults to `nearest` (no move when it is already visible). */
    const scrollToIndex = (index: number, align: ScrollAlign = "nearest"): void => {
      const el = host.value;
      if (!el) return;
      if (!windowed()) {
        el.children[index]?.scrollIntoView({ block: align === "nearest" ? "nearest" : align });
        return;
      }
      const scroller = scrollerOf(el);
      const top = scroller ? scroller.getBoundingClientRect().top : 0;
      const h2 = scroller ? scroller.clientHeight : window.innerHeight;
      const above = top - el.getBoundingClientRect().top;
      const delta = scrollDeltaForIndex(offsetsNow(), index, above, h2, align);
      if (delta === 0) return;
      if (scroller) scroller.scrollBy({ top: delta });
      else window.scrollBy({ top: delta });
    };
    expose({ scrollToIndex });

    // Follow the scroller (rAF-throttled, passive).
    onMounted(() => {
      const el = host.value;
      if (!el) return;
      let scroller = scrollerOf(el);
      let frame = 0;
      const measure = (): void => {
        frame = 0;
        if (!windowed()) return;
        scroller = scrollerOf(el) ?? scroller;
        const top = scroller ? scroller.getBoundingClientRect().top : 0;
        scrollTop.value = top - el.getBoundingClientRect().top;
        viewport.value = scroller ? scroller.clientHeight : window.innerHeight;
      };
      const schedule = (): void => {
        if (!frame) frame = requestAnimationFrame(measure);
      };
      const target: HTMLElement | Window = scroller ?? window;
      target.addEventListener("scroll", schedule, { passive: true });
      window.addEventListener("resize", schedule);
      measure();
      onBeforeUnmount(() => {
        target.removeEventListener("scroll", schedule);
        window.removeEventListener("resize", schedule);
        if (frame) cancelAnimationFrame(frame);
        if (flush) cancelAnimationFrame(flush);
        observer?.disconnect();
      });
    });

    // One shared observer: a mounted item reports its real height; changes rebuild offsets once per frame.
    const observeItem = (node: Element | null, key: string): void => {
      if (!(node instanceof HTMLElement) || typeof ResizeObserver === "undefined") return;
      node.dataset.vkey = key;
      observer ??= new ResizeObserver((entries) => {
        let changed = false;
        for (const e of entries) {
          const t = e.target;
          if (!(t instanceof HTMLElement)) continue;
          const k = t.dataset.vkey;
          if (k === undefined) continue;
          const height = t.offsetHeight;
          if (height > 0 && heights.get(k) !== height) {
            heights.set(k, height);
            changed = true;
          }
        }
        if (changed && !flush) flush = requestAnimationFrame(() => ((flush = 0), (rev.value += 1)));
      });
      watched.add(node);
      observer.observe(node);
    };
    // Rows that scrolled out of the window are gone from the DOM: stop observing them.
    onUpdated(() => {
      for (const node of watched) {
        if (!node.isConnected) {
          observer?.unobserve(node);
          watched.delete(node);
        }
      }
    });

    return (): VNode => {
      const items = props.items;
      const isWindowed = windowed();
      const range: VirtualRange = isWindowed
        ? computeWindow(offsetsNow(), scrollTop.value, viewport.value, props.overscan)
        : { start: 0, end: items.length, padTop: 0, padBottom: 0, total: 0 };
      return h(
        "div",
        {
          ref: host,
          role: "list",
          "aria-label": props.label,
          class: "ra-vl",
          "data-ra-virtual-list": "",
          style: isWindowed ? { paddingTop: `${range.padTop}px`, paddingBottom: `${range.padBottom}px` } : undefined,
        },
        items.slice(range.start, range.end).map((item, k) =>
          h(
            "div",
            {
              key: item.key,
              role: "listitem",
              class: "ra-vi",
              "data-ra-virtual-item": "",
              "aria-setsize": items.length,
              "aria-posinset": range.start + k + 1,
              ref: (node: unknown) => observeItem(node instanceof Element ? node : null, item.key),
            },
            slots.item?.({ item, index: range.start + k }),
          ),
        ),
      );
    };
  },
});

/** The toaster: a toast queue (ui-core `createToastQueue`) with `subscribe`, `get`, `success`, `error`, `warning`, `info`, `connection`, `prompt`, `permanent`, `remove`, `removeByKey`. */
export type ToasterStore = ToastQueue;

/** Create a toaster. `options` swap the timer and id source (tests). */
export function createToaster(options: ToastQueueOptions = {}): ToasterStore {
  return createToastQueue(options);
}

const TOASTER_KEY = Symbol.for("reactive-agents.vue.toaster");

/** Make `toaster` the toaster of every component below the caller. Call from `setup`. */
export function provideToaster(toaster: ToasterStore): void {
  provide(TOASTER_KEY, toaster);
}

/** The toaster provided above the caller, if one was. Call from `setup`. */
export function useToaster(): ToasterStore | undefined {
  return inject<ToasterStore | undefined>(TOASTER_KEY, undefined);
}

const KIND_ICON: Record<Toast["kind"], string> = {
  success: "check-circle",
  error: "alert-circle",
  warning: "alert",
  info: "info",
  connection: "bolt",
};
const BUTTON_VARIANT = { primary: "primary", danger: "danger", ghost: "default" } as const;
const roleOf = (t: Toast): "alert" | "status" => (t.kind === "error" || t.kind === "warning" ? "alert" : "status");

/**
 * The toast stack: fixed to the bottom corner, newest last. Pass a `toaster` (from
 * `createToaster()`) or share one through `provideToaster`; with neither it renders nothing. Each
 * toast shows an icon for its kind, a title, an optional message and link, optional action
 * buttons, and a dismiss button. Errors and warnings are announced assertively (`role="alert"`),
 * the rest politely (`role="status"`). Toasts time out by their own `durationMs`; hovering or
 * focusing the stack pauses every countdown. At most `toaster.maxVisible` (3) timed toasts show at
 * once; later ones wait for a free slot. Sticky toasts (no timeout) and errors always show at once.
 * `vertical="top"` pins the stack under the top edge (`top` px). At 640px or narrower the stack spans the width with 16px margins, and
 * it keeps clear of the safe-area inset. A toast slides in and out (none under reduced motion).
 *
 * Customize: `--ra-*` variables (`--ra-surface-pop`, `--ra-shadow-pop`, `--ra-z-toast`, the
 * outcome colours); `bottom` (px, to lift the stack over a bottom bar); `side`; the `icon` slot
 * (per toast; receives the toast) or the `item` slot (replaces the whole card; receives
 * `{ toast, dismiss }`); `data-ra-toaster`, `data-ra-toast` and `data-kind` hooks.
 */
export const Toaster = defineComponent({
  name: "RaToaster",
  props: {
    /** The toaster to render; defaults to the one provided above. */
    toaster: { type: Object as PropType<ToasterStore | undefined>, default: undefined },
    /** Distance from the viewport bottom, px (default 24). */
    bottom: { type: Number, default: 24 },
    /** Which corner (default right). */
    side: { type: String as PropType<"left" | "right">, default: "right" },
    /** Pin the stack to the bottom (default) or the top edge. */
    vertical: { type: String as PropType<"top" | "bottom">, default: "bottom" },
    /** Distance from the viewport top, px, when `vertical` is `top` (default 16; use the header height to sit below it). */
    top: { type: Number, default: 16 },
    /** Accessible name of the dismiss button. */
    dismissLabel: { type: String, default: "Dismiss" },
    /** Registry that wins over the provided one. */
    icons: { type: Object as PropType<IconRegistry | undefined>, default: undefined },
  },
  setup(props, { slots }) {
    const inherited = useToaster();
    const current = (): ToasterStore | undefined => props.toaster ?? inherited;
    // Seeded from the current stack so a server render (where hooks do not run) shows it too.
    const toasts = useStoreRef<readonly Toast[]>(current, current()?.get() ?? []);
    const busyId = ref<string | null>(null);

    const runButton = async (t: Toast, b: ToastButton): Promise<void> => {
      busyId.value = t.id;
      try {
        await b.onClick();
        if (b.closeOnClick !== false) current()?.remove(t.id);
      } finally {
        busyId.value = null;
      }
    };

    // Hovering or focusing the stack holds every countdown; leaving it continues them.
    let gate: { toaster: ToasterStore; set: ReturnType<typeof createPauseGate>["set"] } | undefined;
    const holds = (source: "hover" | "focus", on: boolean): void => {
      const toaster = current();
      if (!toaster) return;
      if (gate?.toaster !== toaster) gate = { toaster, set: createPauseGate(toaster).set };
      gate.set(source, on);
    };
    const leave = (e: MouseEvent | FocusEvent, source: "hover" | "focus"): void => {
      const to = e.relatedTarget;
      if (to instanceof Node && (e.currentTarget as HTMLElement).contains(to)) return;
      holds(source, false);
    };

    return (): VNode => {
      const toaster = current();
      const attrs = {
        class: "ra-toaster",
        "data-ra-toaster": "",
        "data-side": props.side,
        "data-vertical": props.vertical,
        style: props.vertical === "top" ? { top: `${props.top}px` } : { bottom: `${props.bottom}px` },
        "aria-live": "polite",
        onMouseenter: () => holds("hover", true),
        onMouseleave: (e: MouseEvent) => leave(e, "hover"),
        onFocusin: () => holds("focus", true),
        onFocusout: (e: FocusEvent) => leave(e, "focus"),
      };
      const shown = visibleToasts(toasts.value ?? [], toaster?.maxVisible ?? Number.POSITIVE_INFINITY);
      const cards = shown.flatMap((t) => {
          const dismiss = (): void => toaster?.remove(t.id);
          if (slots.item) return slots.item({ toast: t, dismiss });
          return h("div", { key: t.id, class: "ra-toast", role: roleOf(t), "data-ra-toast": "", "data-kind": t.kind }, [
            h("span", { class: "ra-toast-icon" }, slots.icon ? slots.icon(t) : [h(RaIcon, { name: KIND_ICON[t.kind], size: 16, icons: props.icons })]),
            h("div", { class: "ra-toast-body" }, [
              h("div", { class: "ra-toast-title" }, t.title),
              t.message ? h("p", { class: "ra-toast-message" }, t.message) : null,
              t.action ? h("a", { class: "ra-toast-link", href: t.action.href, onClick: dismiss }, t.action.label) : null,
              t.buttons && t.buttons.length > 0
                ? h(
                    "div",
                    { class: "ra-toast-buttons" },
                    t.buttons.map((b) =>
                      h(RaButton, { key: b.label, variant: BUTTON_VARIANT[b.variant ?? "ghost"], disabled: busyId.value === t.id, onClick: () => void runButton(t, b) }, () => b.label),
                    ),
                  )
                : null,
            ]),
            h("button", { type: "button", class: "ra-toast-x", "aria-label": props.dismissLabel, onClick: dismiss }, [h(RaIcon, { name: "x", size: 14, icons: props.icons })]),
          ]);
      });
      // Default cards slide out through a TransitionGroup; a custom `item` card owns its own exit.
      return slots.item ? h("div", attrs, cards) : h(TransitionGroup, { tag: "div", name: "ra-toast", ...attrs }, () => cards);
    };
  },
});
