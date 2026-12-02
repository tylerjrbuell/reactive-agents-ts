/**
 * One cost label for runs on local providers. A local model has no per-token bill, so a $0 total
 * reads "free (local)" (the /models page wording, ui-core `formatModelPrice`), never `$0.00` or
 * `price unknown`. Locality comes from the provider list (`PROVIDER_FALLBACK` / the server's
 * `local` flag); no separate list is kept here. Pure.
 */
import { formatCostTotal } from "@reactive-agents/ui-core";
import { PROVIDER_FALLBACK } from "$lib/providers.js";

/** Label for a zero cost on a local provider; matches ui-core `formatModelPrice` for local prices. */
export const FREE_LOCAL_LABEL = "free (local)";

const LOCAL_IDS: ReadonlySet<string> = new Set(PROVIDER_FALLBACK.filter((p) => p.local).map((p) => p.id));

/** True when `provider` is a local provider id (ollama, litellm, test). */
export function isLocalProviderId(provider: string | null | undefined): boolean {
  return provider !== undefined && provider !== null && LOCAL_IDS.has(provider.trim().toLowerCase());
}

/** Provider id of a cost-rollup model key (`ollama/qwen3:4b` -> `ollama`); `undefined` for a bare model. */
export function providerOfModelKey(key: string): string | undefined {
  const i = key.indexOf("/");
  return i > 0 ? key.slice(0, i) : undefined;
}

/**
 * Cost text for a run or bucket. `local` (the run's provider is local, or every model in the
 * sample is) turns a zero total into {@link FREE_LOCAL_LABEL}; a positive amount keeps the
 * shared `formatCostTotal` text so a priced call is never hidden.
 */
export function costText(usd: number, complete: boolean, local: boolean): string {
  if (local && usd <= 0) return FREE_LOCAL_LABEL;
  return formatCostTotal(usd, complete);
}

/** {@link costText} for a run on `provider`. */
export function runCostText(usd: number, complete: boolean, provider: string | null | undefined): string {
  return costText(usd, complete, isLocalProviderId(provider));
}
