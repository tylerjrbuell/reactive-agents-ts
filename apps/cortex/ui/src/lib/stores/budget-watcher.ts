/**
 * budget-watcher.ts: the app-wide budget state and its alerts.
 *
 * Reads `GET /api/budgets` into {@link budgetState} (the Costs page, the top-bar badge and the banner
 * all read it) and raises a toast for each alert that is new since the last read. It refreshes on
 * start, on `cortex.resource.changed` (`resource: "budgets"`) and `CortexBudgetAlert` WebSocket push
 * events, on WebSocket reconnect, and on window focus — with zero idle `setInterval` polling.
 */
import { writable } from "svelte/store";
import { toast } from "./toast-store.js";
import { alertToast, COSTS_HREF, fetchBudgets, freshEvents, type BudgetsResponse } from "../budgets.js";

/** The last budgets read, or null before the first. */
export const budgetState = writable<BudgetsResponse | null>(null);

let lastSeen: number | undefined;
let inFlight: Promise<void> | null = null;

/** Read the budgets now and toast what is new. Concurrent calls share one request. Never throws. */
export function refreshBudgets(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = fetchBudgets()
    .then((res) => {
      budgetState.set(res);
      const next = freshEvents(res.events, lastSeen);
      lastSeen = next.lastSeen;
      for (const e of next.fresh) {
        const t = alertToast(e);
        if (!t) continue;
        const action = { label: t.href ? "Open run" : "Open budgets", href: t.href ?? COSTS_HREF };
        if (t.kind === "error") toast.error(t.title, t.message, action, `budget:${e.id}`);
        else toast.warning(t.title, t.message);
      }
    })
    .catch(() => {
      /* the server is away: keep the last state, reconnect or focus resync retries */
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Options for {@link startBudgetWatcher}. */
export interface BudgetWatcherOptions {
  /** Optional push subscription (e.g. from a test or custom WS bridge) that triggers a refresh. */
  readonly subscribe?: (onPush: () => void) => () => void;
}

/** Start watching via initial fetch + WS push invalidation + reconnect/focus resync; returns the stop. */
export function startBudgetWatcher(opts?: BudgetWatcherOptions): () => void {
  const onResourceChanged = (e: Event): void => {
    const detail = (e as CustomEvent<{ resource?: string }>).detail;
    if (detail?.resource === "budgets") void refreshBudgets();
  };
  const onReconnected = (): void => {
    void refreshBudgets();
  };
  const onFocus = (): void => {
    void refreshBudgets();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    window.addEventListener("cortex:ws-reconnected", onReconnected);
    window.addEventListener("focus", onFocus);
  }
  const offCustom = opts?.subscribe?.(() => void refreshBudgets());

  void refreshBudgets();
  return () => {
    offCustom?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("cortex:resource-changed", onResourceChanged);
      window.removeEventListener("cortex:ws-reconnected", onReconnected);
      window.removeEventListener("focus", onFocus);
    }
  };
}
