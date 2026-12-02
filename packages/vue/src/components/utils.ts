/**
 * Small helpers the Vue blocks share. Internal: none of these is part of the public surface.
 */
import * as vue from "vue";
import { getCurrentInstance, onMounted, shallowRef, watch, type ComponentInternalInstance, type ShallowRef } from "vue";

/** A store with the `subscribe` contract the ui-core controllers use (runs now and on every change). */
export interface Subscribable<T> {
  readonly subscribe: (run: (value: T) => void) => () => void;
}

/**
 * Mirror an external store into a ref. The ref starts at `seed` (so a server render shows the
 * current value), and after mount it follows `source()`; a change of source re-subscribes. Server
 * rendering never subscribes, so nothing leaks.
 */
export function useStoreRef<T>(source: () => Subscribable<T> | undefined, seed: T | undefined): ShallowRef<T | undefined> {
  const state = shallowRef<T | undefined>(seed);
  onMounted(() => {
    watch(
      source,
      (store, _prev, onCleanup) => {
        if (!store) {
          state.value = undefined;
          return;
        }
        onCleanup(
          store.subscribe((next) => {
            state.value = next;
          }),
        );
      },
      { immediate: true },
    );
  });
  return state;
}

/**
 * Whether the parent passed a listener for the event `name` (`"hide"` looks for `onHide`). Emits
 * cannot answer this, and the cards need it: Dismiss shows only when the host handles `hide` or
 * `dismiss`. Read at render time so a listener added later counts.
 */
export function listenerPresence(instance: ComponentInternalInstance | null = getCurrentInstance()): (name: string) => boolean {
  return (name) => {
    const props: Record<string, unknown> = instance?.vnode.props ?? {};
    const handler = props[`on${name.charAt(0).toUpperCase()}${name.slice(1)}`];
    return typeof handler === "function" || (Array.isArray(handler) && handler.length > 0);
  };
}

/** Join class names, skipping empty ones. */
export function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter((p): p is string => typeof p === "string" && p !== "").join(" ");
}

let uidCount = 0;
/**
 * An id fragment for ids that tie a label or description to its control. Uses Vue's `useId`
 * (3.5+, stable across server and client) and falls back to a counter on older Vue. Call from `setup`.
 */
export function componentUid(prefix: string): string {
  const useId: (() => string) | undefined = "useId" in vue && typeof vue.useId === "function" ? vue.useId : undefined;
  if (useId) return `${prefix}-${useId()}`;
  uidCount += 1;
  return `${prefix}-${uidCount}`;
}
