/**
 * The one place a refused start is handled. Every way to start spend (a desk run, a rerun or fork, a
 * chat turn, an eval run) is an HTTP request the server may refuse with 402 and a `blocked` body when a
 * day or month budget is used up (server `services/budget-gate.ts`). This wraps `fetch`: on such a
 * refusal it asks the person (`ask`); on "override once" it sends the same request again with the
 * single-use token, on anything else it hands back the original 402 so the caller shows the server's
 * message. Nothing is started without the person saying so. Pure of the DOM: `base` and `ask` are given.
 */
import { BUDGET_OVERRIDE_HEADER, blockOfBody, type BudgetBlock } from "$lib/budgets.js";

/** The call shape of `fetch` (the runtime's `typeof fetch` also carries extras such as `preconnect`). */
type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** `fetch`, plus the override flow for a refused start. */
export function budgetAwareFetch(base: FetchFn, ask: (block: BudgetBlock) => Promise<boolean>): FetchFn {
  return async (input, init) => {
    // A Request body can be read once: keep a copy for the retry.
    const again = input instanceof Request ? input.clone() : input;
    const res = await base(input, init);
    if (res.status !== 402) return res;
    let block: BudgetBlock | undefined;
    try {
      block = blockOfBody(await res.clone().json());
    } catch {
      return res;
    }
    if (!block || !(await ask(block))) return res;
    const headers = new Headers(init?.headers ?? (again instanceof Request ? again.headers : undefined));
    headers.set(BUDGET_OVERRIDE_HEADER, block.overrideToken);
    return base(again, { ...init, headers });
  };
}

/**
 * Install the wrapper over `globalThis.fetch` once; returns the restore. Called by the root layout,
 * with `ask` opening the confirmation dialog.
 */
export function installBudgetFetch(ask: (block: BudgetBlock) => Promise<boolean>, target: { fetch: FetchFn } = globalThis): () => void {
  const original = target.fetch;
  // `Object.assign` keeps the runtime's extra members (`preconnect`) on the replacement.
  target.fetch = Object.assign(budgetAwareFetch(original.bind(globalThis), ask), original);
  return () => {
    target.fetch = original;
  };
}
