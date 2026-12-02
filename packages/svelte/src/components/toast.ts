/**
 * Toast store and context API. `createToaster()` makes a toast queue (ui-core
 * `createToastQueue` with the platform's timers); it is a Svelte store, so `$toaster` reads the
 * stack. Hand it to `<Toaster {toaster} />` as a prop, or share one with a subtree through
 * `setToaster` / `getToaster`. An app that wants a global makes one module-level instance:
 * `export const toast = createToaster();`.
 */
import { getContext, setContext } from "svelte";
import { createToastQueue, type ToastQueue, type ToastQueueOptions } from "@reactive-agents/ui-core";

/** The toaster: a store of the toast stack plus `success`, `error`, `warning`, `info`, `connection`, `prompt`, `permanent`, `remove`, `removeByKey`. */
export type ToasterStore = ToastQueue;

/** Create a toaster. `options` swap the timer and id source (tests). */
export function createToaster(options: ToastQueueOptions = {}): ToasterStore {
  return createToastQueue(options);
}

const TOASTER_KEY = Symbol.for("reactive-agents.svelte.toaster");

/** Make `toaster` the toaster of every component below the caller. Call during component init. */
export function setToaster(toaster: ToasterStore): void {
  setContext(TOASTER_KEY, toaster);
}

/** The toaster in context, if one was set. Call during component init. */
export function getToaster(): ToasterStore | undefined {
  return getContext<ToasterStore | undefined>(TOASTER_KEY);
}
