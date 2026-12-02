/**
 * A small render harness for tests that need real DOM events (typing, keys, focus) from React.
 *
 * Why not `@testing-library/react`: react-dom feature-detects the DOM once, when it is first
 * evaluated, and the other test files in this package import it before any DOM exists (Bun also
 * evaluates a CommonJS import before the importing file's own code, and this package's `bunfig.toml`
 * preload is not applied from the repo root). Loaded that way react-dom falls back to an IE-era
 * polyfill that throws on keydown and never fires `onChange`. This harness registers happy-dom and
 * then loads its OWN copy of react-dom (a query-suffixed import is a separate module instance, while
 * `react` stays shared), so it works whatever ran before it. It uses `@testing-library/dom` (a peer
 * dependency of `@testing-library/react`, so installed wherever that is) for queries and events,
 * wrapped in React's `act`.
 *
 * Import it first in the test file; call `useDom()` once at the top level (it acquires the DOM in
 * `beforeAll` and releases it in `afterAll`) and `cleanup` in `afterEach`.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll } from "bun:test";
import * as React from "react";
import type { Root } from "react-dom/client";
import { configure, fireEvent as domFireEvent, getQueriesForElement, waitFor as domWaitFor } from "@testing-library/dom";
import { acquireDom, releaseDom } from "./dom-first.js";

/** Give the calling test file a DOM for its tests (acquired in `beforeAll`, released in `afterAll`). */
export function useDom(): void {
  beforeAll(acquireDom);
  afterAll(releaseDom);
}

interface ClientApi {
  readonly createRoot: (container: Element) => Root;
}

const isClientApi = (m: unknown): m is ClientApi => typeof m === "object" && m !== null && "createRoot" in m && typeof m.createRoot === "function";

const reactDomDir = join(createRequire(import.meta.url).resolve("react-dom/package.json"), "..");
const loaded: unknown = await import(`${join(reactDomDir, "cjs", "react-dom.development.js")}?fresh-dom`);
if (!isClientApi(loaded)) throw new Error("react-dom copy has no createRoot");
const { createRoot } = loaded;
// react-dom has seen the DOM it needed; hand the globals back until a test file asks for them.
releaseDom();

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Run `fn` inside React's `act` and return its result. */
export function act<T>(fn: () => T): T {
  let result!: T;
  React.act(() => {
    result = fn();
  });
  return result;
}
/** Run an async `fn` inside React's `act`; resolves after effects and state updates settle. */
export async function actAsync(fn: () => Promise<void>): Promise<void> {
  await React.act(fn);
}

configure({
  eventWrapper: (cb) => act(cb),
  asyncWrapper: async (cb) => {
    const prev = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      return await cb();
    } finally {
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev;
    }
  },
});

/** Dispatch DOM events (click, change, keyDown, ...), each wrapped in `act`. */
export const fireEvent = domFireEvent;
/** Poll until `assertion` stops throwing. */
export const waitFor = domWaitFor;

const mounted = new Set<{ root: Root; container: HTMLElement }>();

/** What `render` returns: the container, re-render and unmount, and the testing-library queries bound to the page. */
export interface Rendered extends ReturnType<typeof getQueriesForElement> {
  readonly container: HTMLElement;
  rerender(ui: React.ReactElement): void;
  unmount(): void;
}

/** Mount `ui` in a fresh container on `document.body`. */
export function render(ui: React.ReactElement): Rendered {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  mounted.add(entry);
  act(() => root.render(ui));
  return {
    container,
    ...getQueriesForElement(document.body),
    rerender: (next) => act(() => root.render(next)),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
      mounted.delete(entry);
    },
  };
}

/** Unmount everything `render` mounted (call in `afterEach`). */
export function cleanup(): void {
  for (const { root, container } of [...mounted]) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.clear();
}
