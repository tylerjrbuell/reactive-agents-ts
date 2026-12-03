/**
 * Internal helpers for the run composables (lifecycle, error text). Not part of the public surface.
 */
import { getCurrentInstance, getCurrentScope, onMounted, onScopeDispose } from "vue";

/**
 * Run `start` once the caller is live on the client: after mount inside a component (so a server
 * render never opens a stream), at once when called outside a component (an effect scope, a store).
 */
export function onClientStart(start: () => void): void {
  if (getCurrentInstance()) onMounted(start);
  else start();
}

/** Run `stop` when the owning effect scope (a component's, or one the caller made) is disposed. */
export function onDispose(stop: () => void): void {
  if (getCurrentScope()) onScopeDispose(stop);
}

/**
 * The text of a thrown value: its `message` when it carries one (read by shape, so an error from
 * another realm or a custom transport reads the same), else its string form.
 */
export function messageOf(err: unknown): string {
  return typeof err === "object" && err !== null && "message" in err && typeof err.message === "string" ? err.message : String(err);
}
