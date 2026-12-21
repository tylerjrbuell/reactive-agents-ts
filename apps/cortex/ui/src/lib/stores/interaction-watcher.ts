/**
 * interaction-watcher.ts — app-wide durable-HITL `request_user_input` prompts.
 *
 * Fetches `/api/runs/pending-interactions` into `pendingInteractions` on mount,
 * on `cortex.resource.changed` (`resource: "interactions"`) WebSocket push
 * invalidation, and on WebSocket reconnect (zero idle `setInterval` polling).
 * Unlike `approval-watcher.ts` (which raises a yes/no toast), interactions can
 * require richer input (choice, confirmation, form) — so instead of a toast we
 * surface a panel-readable store that the Runs page's `runs/WaitingOnYou.svelte`
 * subscribes to and renders controls for.
 */
import { writable } from "svelte/store";
import type { PendingInteractionWire } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "../constants.js";

/** Shared store of currently-pending interactions, updated via WS push invalidation. */
export const pendingInteractions = writable<PendingInteractionWire[]>([]);

let inFlight: Promise<void> | null = null;

/** Fetch `/api/runs/pending-interactions` once. Concurrent calls share one request. Never throws. */
export function refreshInteractions(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/runs/pending-interactions`);
      if (!res.ok) return;
      const interactions =
        ((await res.json()) as { interactions?: PendingInteractionWire[] }).interactions ?? [];
      pendingInteractions.set(interactions);
    } catch {
      /* server unreachable — reconnect resync will retry */
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Options for {@link startInteractionWatcher}. */
export interface InteractionWatcherOptions {
  /** Optional push subscription (e.g. from a test or custom WS bridge) that triggers a refresh. */
  readonly subscribe?: (onPush: () => void) => () => void;
}

/**
 * Start watching pending `request_user_input` interactions via initial fetch +
 * `cortex.resource.changed` WS push invalidation + reconnect resync (zero `setInterval` polling).
 * Returns a stop fn.
 */
export function startInteractionWatcher(opts?: InteractionWatcherOptions): () => void {
  const onResourceChanged = (e: Event): void => {
    const detail = (e as CustomEvent<{ resource?: string }>).detail;
    if (detail?.resource === "interactions") void refreshInteractions();
  };
  const onReconnected = (): void => {
    void refreshInteractions();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    window.addEventListener("cortex:ws-reconnected", onReconnected);
  }
  const offCustom = opts?.subscribe?.(() => void refreshInteractions());

  void refreshInteractions();
  return () => {
    offCustom?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("cortex:resource-changed", onResourceChanged);
      window.removeEventListener("cortex:ws-reconnected", onReconnected);
    }
  };
}
