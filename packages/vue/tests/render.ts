/**
 * Test helpers for the Vue blocks: server-render a component to HTML (no DOM), and a small DOM
 * harness (happy-dom) for the interaction tests.
 *
 * Why a custom renderer: `vue`'s DOM renderer captures `document` once, when the module loads, so
 * installing a DOM after the fact never reaches it, and a global DOM would leak into every other
 * test file in the process. `createRenderer` takes the node operations explicitly, so the harness
 * mounts the real components into a happy-dom document it owns. The blocks themselves read
 * `document`, `HTMLElement` and friends lazily (in handlers and hooks), so `withDom` installs those
 * globals for the length of one test body and restores them after.
 */
import { createRenderer, h, normalizeClass, normalizeStyle, type Component, type VNode } from "vue";
import { renderToString } from "vue/server-renderer";
import { Window, type Element as HElement, type Node as HNode } from "happy-dom";

type Slots = Record<string, (props: never) => VNode | VNode[] | string>;

/** Server-render `component` with `props` (and slots); returns the HTML with no comment markers. */
export async function renderToHtml(component: Component, props: Record<string, unknown> = {}, slots?: Slots): Promise<string> {
  const html = await renderToString(h(component, props, slots));
  return html.replace(/<!--[^]*?-->/g, "");
}

/** The `data-action` values in `html`, in order. */
export const actionsOf = (html: string): string[] => [...html.matchAll(/data-action="([a-z-]+)"/g)].map((m) => m[1] ?? "");

const SVG_NS = "http://www.w3.org/2000/svg";
/** Properties Vue sets on the element object, not as attributes. */
const DOM_PROPS = new Set(["value", "checked", "selected", "innerHTML", "textContent", "disabled"]);

type Listener = Parameters<HElement["addEventListener"]>[1];

/** Per-element listener table so an updated handler replaces the old one. */
const listeners = new WeakMap<HElement, Map<string, Listener>>();

function patchEvent(el: HElement, key: string, next: unknown): void {
  const name = key.slice(2).toLowerCase();
  const table = listeners.get(el) ?? new Map<string, Listener>();
  listeners.set(el, table);
  const old = table.get(name);
  if (old) el.removeEventListener(name, old);
  table.delete(name);
  const handlers: unknown[] = Array.isArray(next) ? next : [next];
  const fns = handlers.filter((f): f is (e: unknown) => void => typeof f === "function");
  if (fns.length === 0) return;
  const invoker: Listener = (e) => {
    for (const f of fns) f(e);
  };
  table.set(name, invoker);
  el.addEventListener(name, invoker);
}

function makeRenderer(win: Window) {
  const doc = win.document;
  return createRenderer<HNode, HElement>({
    insert: (child, parent, anchor) => void parent.insertBefore(child, anchor ?? null),
    remove: (child) => void child.parentNode?.removeChild(child),
    createElement: (tag, namespace) => (namespace === "svg" ? doc.createElementNS(SVG_NS, tag) : doc.createElement(tag)),
    createText: (text) => doc.createTextNode(text),
    createComment: (text) => doc.createComment(text),
    setText: (node, text) => {
      node.textContent = text;
    },
    setElementText: (el, text) => {
      el.textContent = text;
    },
    parentNode: (node) => (node.parentNode instanceof win.Element ? node.parentNode : null),
    nextSibling: (node) => node.nextSibling,
    patchProp(el, key, _prev, next) {
      if (/^on[A-Z]/.test(key)) return patchEvent(el, key, next);
      if (key === "class") return void el.setAttribute("class", normalizeClass(next));
      if (key === "style") {
        const style = normalizeStyle(next);
        const css = typeof style === "string" ? style : Object.entries(style ?? {}).map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}: ${String(v)}`).join("; ");
        return void el.setAttribute("style", css);
      }
      if (DOM_PROPS.has(key)) {
        Reflect.set(el, key, key === "value" && next == null ? "" : next);
        // Keep the attribute in sync so tests can query it, as a server render would show it.
        if (key === "disabled") (next ? el.setAttribute("disabled", "") : el.removeAttribute("disabled"));
        return;
      }
      if (next == null || (next === false && !key.startsWith("aria-") && !key.startsWith("data-"))) return void el.removeAttribute(key);
      el.setAttribute(key, next === true ? "" : String(next));
    },
  });
}

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "SVGElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"] as const;

/** A mounted component and the happy-dom tree it lives in. */
export interface Mounted {
  readonly root: HElement;
  readonly win: Window;
  /** Wait for Vue's queued DOM updates and any promise the handlers started. */
  flush(): Promise<void>;
  unmount(): void;
}

/**
 * Run `body` with a happy-dom window installed as the globals the blocks read, then restore them.
 * `mount(component, props, slots)` renders the component into that window.
 */
export async function withDom(body: (mount: (component: Component, props?: Record<string, unknown>, slots?: Slots) => Mounted, win: Window) => Promise<void>): Promise<void> {
  const win = new Window({ url: "http://localhost/" });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const name of GLOBALS) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    const value: unknown = Reflect.get(win, name);
    Object.defineProperty(globalThis, name, { value: typeof value === "function" && /^[a-z]/.test(name) ? value.bind(win) : value, configurable: true, writable: true });
  }
  const renderer = makeRenderer(win);
  const mounts: Mounted[] = [];
  try {
    await body((component, props = {}, slots) => {
      const host = win.document.createElement("div");
      win.document.body.appendChild(host);
      const app = renderer.createApp({ render: () => h(component, props, slots) });
      app.mount(host);
      const mounted: Mounted = {
        root: host,
        win,
        flush: async () => {
          await Promise.resolve();
          await new Promise((r) => setTimeout(r, 0));
          // A `Transition`/`TransitionGroup` leave removes its node only after two animation
          // frames (Vue's `nextFrame`), which happy-dom runs as two chained `setImmediate`s. The
          // timer above can fire before the second one on a slow host (CI), leaving a dismissed
          // node in the DOM. Two chained frames queued now run after Vue's: immediates are FIFO.
          await new Promise((r) => win.requestAnimationFrame(() => win.requestAnimationFrame(r)));
        },
        unmount: () => app.unmount(),
      };
      mounts.push(mounted);
      return mounted;
    }, win);
  } finally {
    for (const m of mounts) m.unmount();
    for (const name of GLOBALS) {
      const was = saved.get(name);
      if (was) Object.defineProperty(globalThis, name, was);
      else Reflect.deleteProperty(globalThis, name);
    }
    await win.happyDOM.close();
  }
}
