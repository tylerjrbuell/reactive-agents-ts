/**
 * Cost attribution view model (Costs page, run view "Cost by purpose"): the wire
 * types of `GET /api/costs/rollup` and `GET /api/runs/:id/cost-breakdown`
 * (server `services/cost-rollup.ts`), the labels and the bar geometry. Pure; the
 * components draw what this returns and the server does all the arithmetic.
 */
import { formatTokens } from "@reactive-agents/ui-core";
import { costText, isLocalProviderId, providerOfModelKey } from "$lib/local-cost.js";
import { CORTEX_SERVER_URL } from "$lib/constants.js";

/** One bucket: a purpose, model, agent, day or a total (server `CostBucket`). */
export interface CostBucket {
  readonly key: string;
  readonly label?: string;
  readonly calls: number;
  readonly runs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly estimatedCacheSavingsUsd?: number;
  readonly costUsd: number;
  readonly costComplete: boolean;
}

/** Wire shape of `GET /api/runs/:id/cost-breakdown`. */
export interface RunCostBreakdown {
  readonly runId: string;
  readonly totals: CostBucket;
  readonly byPurpose: readonly CostBucket[];
  readonly byModel: readonly CostBucket[];
  readonly source: "exchanges" | "completed" | "none";
}

/** Wire shape of `GET /api/costs/rollup`. */
export interface CostRollup {
  readonly days: number;
  readonly agentId?: string;
  readonly totals: CostBucket;
  readonly byPurpose: readonly CostBucket[];
  readonly byModel: readonly CostBucket[];
  readonly byAgent: readonly CostBucket[];
  readonly byDay: readonly CostBucket[];
  readonly sample: { readonly runs: number; readonly limit: number; readonly capped: boolean };
  readonly generatedAt: number;
}

/** Periods the page offers, in days. */
export const COST_PERIODS = [7, 30, 90] as const;
/** The period the page opens with. */
export const DEFAULT_COST_PERIOD = 30;

/** What the rollup can be grouped by, in tab order. */
export const COST_GROUPS = ["purpose", "model", "agent", "day"] as const;
/** A group-by id. */
export type CostGroup = (typeof COST_GROUPS)[number];

/** Tab label of a group. */
export const GROUP_LABEL: Readonly<Record<CostGroup, string>> = { purpose: "Purpose", model: "Model", agent: "Agent", day: "Day" };

const PURPOSE_LABEL: Readonly<Record<string, string>> = {
  think: "Reasoning (think)",
  plan: "Planning",
  synthesize: "Synthesis",
  extract: "Extraction",
  classify: "Classification",
  verify: "Verification",
  unattributed: "Unattributed",
};

const PURPOSE_NOTE: Readonly<Record<string, string>> = {
  think: "The agent's own turns",
  plan: "Planning calls",
  synthesize: "Composing the final answer",
  extract: "Pulling structured data out of text",
  classify: "Routing and classification",
  verify: "Checking the answer",
  unattributed: "Debrief and calls that recorded no purpose",
};

/** Plain name of a call purpose (core `LlmCallPurpose`); an unknown one shows as recorded. */
export function purposeLabel(purpose: string): string {
  return PURPOSE_LABEL[purpose] ?? purpose;
}

/** One line on what a purpose covers; empty for an unknown one. */
export function purposeNote(purpose: string): string {
  return PURPOSE_NOTE[purpose] ?? "";
}

/** The bucket's row title in a group. */
export function bucketTitle(group: CostGroup, b: CostBucket): string {
  if (group === "purpose") return purposeLabel(b.key);
  return b.label ?? b.key;
}

/**
 * Spend as text: exact when complete, `≥ $x` when some call had no known price. `local` (see
 * {@link allLocalModels}) turns a zero total into `free (local)`, the one label for local inference.
 */
export function spendText(b: Pick<CostBucket, "costUsd" | "costComplete">, local = false): string {
  return costText(b.costUsd, b.costComplete, local);
}

/** True when the model buckets are non-empty and every key (`provider/model`) names a local provider. */
export function allLocalModels(byModel: readonly Pick<CostBucket, "key">[]): boolean {
  return byModel.length > 0 && byModel.every((m) => isLocalProviderId(providerOfModelKey(m.key)));
}

/**
 * The note for a sample that mixes local and hosted models: a zero-spend purpose, agent or day
 * bucket cannot say whether its calls were free (local) or unpriced, so the UI says so rather
 * than guess. `""` when the sample is all local, all hosted, or the group is `model` (each
 * model row knows its own provider).
 */
export function mixedLocalNote(byModel: readonly Pick<CostBucket, "key">[], group: CostGroup): string {
  if (group === "model") return "";
  const local = byModel.filter((m) => isLocalProviderId(providerOfModelKey(m.key))).length;
  if (local === 0 || local === byModel.length) return "";
  return "This sample mixes local and hosted models. A bucket with no spend may hold free (local) calls or calls with no known price; the Model tab tells them apart.";
}

/** Tokens as text with the in/out split when there is one: `1.2k (900 in, 300 out)`. */
export function tokensText(b: Pick<CostBucket, "tokens" | "tokensIn" | "tokensOut">): string {
  const split = b.tokensIn + b.tokensOut > 0 ? ` (${formatTokens(b.tokensIn)} in, ${formatTokens(b.tokensOut)} out)` : "";
  return `${formatTokens(b.tokens)}${split}`;
}

/** Honest prompt-cache savings summary (`$0.042 saved · 12.4k read`), or `""` when no cache tokens exist. */
export function cacheSavingsSummary(
  b: Pick<CostBucket, "cacheReadTokens" | "cacheWriteTokens" | "estimatedCacheSavingsUsd">,
): string {
  const read = b.cacheReadTokens ?? 0;
  const write = b.cacheWriteTokens ?? 0;
  const saved = b.estimatedCacheSavingsUsd ?? 0;
  if (read <= 0 && write <= 0) return "";
  const parts: string[] = [];
  if (saved > 0) parts.push(`~$${saved < 0.01 ? saved.toFixed(4) : saved.toFixed(2)} saved`);
  if (read > 0) parts.push(`${formatTokens(read)} cache read`);
  if (write > 0) parts.push(`${formatTokens(write)} cache write`);
  return parts.join(" · ");
}

/**
 * Bar width percent for a bucket: by spend when any bucket has spend, else by
 * tokens (an all-free list, such as local models, still shows its proportions).
 */
export function barWidths(buckets: readonly CostBucket[]): ReadonlyMap<string, number> {
  const bySpend = buckets.some((b) => b.costUsd > 0);
  const value = (b: CostBucket): number => (bySpend ? b.costUsd : b.tokens);
  const max = Math.max(0, ...buckets.map(value));
  return new Map(buckets.map((b) => [b.key, max > 0 ? Math.max(value(b) > 0 ? 2 : 0, Math.round((value(b) / max) * 100)) : 0]));
}

/** What the bars are sized by, for the legend line. */
export function barBasis(buckets: readonly CostBucket[]): "spend" | "tokens" {
  return buckets.some((b) => b.costUsd > 0) ? "spend" : "tokens";
}

/** The note that says why a total may be low, or `""` when it is complete. */
export function partialNote(b: Pick<CostBucket, "costComplete"> & Partial<Pick<CostBucket, "costUsd">>, local = false): string {
  if (local && (b.costUsd ?? 0) <= 0) return "";
  return b.costComplete ? "" :"Some model calls had no known price, so spend is at least this amount. Tokens are complete.";
}

/** `GET /api/costs/rollup` for a period and optional agent. */
export async function fetchCostRollup(
  days: number,
  agentId: string | undefined,
  fetchImpl: (url: string) => Promise<Response> = (u) => fetch(u),
): Promise<CostRollup> {
  const q = new URLSearchParams({ days: String(days) });
  if (agentId) q.set("agentId", agentId);
  const res = await fetchImpl(`${CORTEX_SERVER_URL}/api/costs/rollup?${q.toString()}`);
  if (!res.ok) throw new Error(`Server returned ${res.status}`);
  return (await res.json()) as CostRollup;
}

/** `GET /api/runs/:id/cost-breakdown`; `null` when the run is unknown. */
export async function fetchRunCostBreakdown(
  runId: string,
  fetchImpl: (url: string) => Promise<Response> = (u) => fetch(u),
): Promise<RunCostBreakdown | null> {
  const res = await fetchImpl(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/cost-breakdown`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Server returned ${res.status}`);
  return (await res.json()) as RunCostBreakdown;
}
