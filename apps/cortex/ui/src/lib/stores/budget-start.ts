/**
 * budget-start.ts: what the root layout starts for spend budgets, as one call: the budget watcher
 * (state, toasts) and the override flow for a refused start (`lib/budget-fetch.ts`) with its
 * confirmation dialog. Returns the stop for both.
 */
import { installBudgetFetch } from "../budget-fetch.js";
import { overrideRequest } from "../budgets.js";
import { confirmAction } from "./confirm-store.js";
import { refreshBudgets, startBudgetWatcher } from "./budget-watcher.js";

/** Start the watcher and wrap `fetch`; a refused start asks "Override once" in a confirm dialog. */
export function startBudgets(): () => void {
  const restoreFetch = installBudgetFetch(async (block) => {
    const ok = await confirmAction({ ...overrideRequest(block), variant: "danger" });
    // The override (or the refusal) changes what the banner should say.
    void refreshBudgets();
    return ok;
  });
  const stopWatch = startBudgetWatcher();
  return () => {
    stopWatch();
    restoreFetch();
  };
}
