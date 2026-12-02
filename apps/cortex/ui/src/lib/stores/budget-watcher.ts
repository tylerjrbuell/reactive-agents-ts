/**
 * budget-watcher.ts: the app-wide budget state and its alerts.
 *
 * Reads `GET /api/budgets` into {@link budgetState} (the Costs page, the top-bar badge and the banner
 * all read it) and raises a toast for each alert that is new since the last read. It refreshes on
 * start, every {@link POLL_MS} while the tab is visible, on window focus, and at once when the server
 * says a new alert happened (a `CortexBudgetAlert` message on the desk channel, `refreshBudgets`).
 */
import { writable } from "svelte/store";
import { toast } from "./toast-store.js";
import { alertToast, COSTS_HREF, fetchBudgets, freshEvents, type BudgetsResponse } from "../budgets.js";

/** The last budgets read, or null before the first. */
export const budgetState = writable<BudgetsResponse | null>(null);

/** Poll interval while the tab is visible. */
export const POLL_MS = 30_000;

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
      /* the server is away: keep the last state, the next poll tries again */
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Start watching; returns the stop. */
export function startBudgetWatcher(): () => void {
  void refreshBudgets();
  const tick = () => {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") void refreshBudgets();
  };
  const timer = setInterval(tick, POLL_MS);
  const onFocus = () => void refreshBudgets();
  window.addEventListener("focus", onFocus);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", onFocus);
  };
}
