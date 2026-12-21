/**
 * Cost attribution (Costs page and the run view's "Cost by purpose"): where a
 * run's tokens and dollars went, by what each model call was for, by model, by
 * agent and by day. Pure: `db/cost-queries.ts` reads the rows, this folds them.
 *
 * Sources and honesty rules:
 * - A call's purpose, model, tokens and USD come from the framework's
 *   `LLMExchangeEmitted` event (`purpose`, `response.tokensIn/tokensOut/costUsd`;
 *   core `LlmCallPurpose`). A run recorded before exchanges existed falls back to
 *   its `LLMRequestCompleted` events, which carry no purpose, so its calls land
 *   under `unattributed`.
 * - The run's stored total (`cortex_runs.cost_usd`, ui-core `foldRunCost`) is the
 *   billed truth and includes calls the exchanges do not cover (the background
 *   debrief). Whatever the attributed calls leave of it is shown as the
 *   `unattributed` purpose, so every breakdown adds up to the run total.
 * - A call with no known price adds no dollars and marks its bucket partial
 *   (`costComplete: false`, a lower bound); its tokens still count. A model that
 *   costs $0 (local) shows real tokens and `$0`, never a guess.
 * - Days are UTC dates of the run's start; a run is not split across midnight.
 */

/** Purpose given to calls with none recorded and to the run-total remainder. */
export const UNATTRIBUTED_PURPOSE = "unattributed";

/** Dollars below this are float noise, not a remainder. */
const EPSILON_USD = 1e-9;

/** One `cortex_runs` row, as the cost fold reads it. */
export interface CostRunRow {
  readonly runId: string;
  readonly agentId: string;
  readonly startedAt: number;
  /** Stored run total (`cost_usd`). */
  readonly costUsd: number;
  /** False when the framework said the total is a lower bound (`cost_complete = 0`). */
  readonly costComplete: boolean;
  /** Stored token total (`tokens_used`). */
  readonly tokensUsed: number;
  readonly provider: string | null;
  readonly model: string | null;
}

/** One cost-bearing event of a run, the fields the fold needs (SQL `json_extract` of the payload). */
export interface RawCostEvent {
  readonly runId: string;
  readonly type: string;
  readonly purpose: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  /** Exchange: `response.tokensIn`; completed: `tokensIn`. */
  readonly tokensIn: number | null;
  readonly tokensOut: number | null;
  /** Completed only: `tokensUsed`. */
  readonly tokensTotal: number | null;
  /** Cached input tokens served from prompt cache. */
  readonly cacheReadTokens?: number | null;
  /** Input tokens written into prompt cache. */
  readonly cacheWriteTokens?: number | null;
  /** Exchange: `response.costUsd`; completed: `estimatedCost`. */
  readonly costUsd: number | null;
  /** Completed only: `priceSource`. */
  readonly priceSource: string | null;
}

/** Tokens and dollars of one bucket (a purpose, model, agent, day, or a total). */
export interface CostBucket {
  readonly key: string;
  /** Display name when the key is not one (an agent's name). */
  readonly label?: string;
  /** Model calls (the remainder row counts none). */
  readonly calls: number;
  /** Distinct runs contributing. */
  readonly runs: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  /** Total tokens: in + out, or the stored total for the remainder. */
  readonly tokens: number;
  /** Prompt-cache read tokens across attributed calls. */
  readonly cacheReadTokens: number;
  /** Prompt-cache creation/write tokens across attributed calls. */
  readonly cacheWriteTokens: number;
  /** Estimated USD saved by prompt cache reads (0 for local/unpriced/no-cache calls). */
  readonly estimatedCacheSavingsUsd: number;
  /** Known spend in USD; a lower bound when `costComplete` is false. */
  readonly costUsd: number;
  /** False when a call had no known price or a contributing run's total is partial. */
  readonly costComplete: boolean;
}

/** One call after attribution (internal fold unit). */
interface Item {
  readonly runId: string;
  readonly agentId: string;
  readonly day: string;
  readonly purpose: string;
  readonly model: string;
  readonly calls: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly tokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly estimatedCacheSavingsUsd: number;
  readonly costUsd: number;
  readonly complete: boolean;
}

/**
 * Deterministic prompt-cache savings estimate in USD from a single priced call.
 * Returns 0 for local ($0), unpriced, or zero-cache-read calls (never fabricated).
 */
export function estimateCallCacheSavingsUsd(input: {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number | undefined;
}): number {
  const { tokensIn, tokensOut, cacheReadTokens, costUsd } = input;
  if (!costUsd || costUsd <= 0 || cacheReadTokens <= 0) return 0;
  const uncachedIn = Math.max(0, tokensIn - cacheReadTokens);
  // Standard prompt-cache read discount (~90% off input rate) with ~4x output weight.
  const billedInputUnits = uncachedIn + 0.1 * cacheReadTokens + 4 * Math.max(0, tokensOut);
  if (billedInputUnits <= 0) return 0;
  const estInputUnitUsd = costUsd / billedInputUnits;
  return cacheReadTokens * estInputUnitUsd * 0.9;
}

const fin = (v: number | null): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** `YYYY-MM-DD` (UTC) of a millisecond timestamp. */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const modelKey = (provider: string | null, model: string | null): string => {
  if (!model) return "unknown";
  return provider ? `${provider}/${model}` : model;
};

/** Price rule of ui-core `llmCallCostOf`, for the fields the SQL read: unknown price adds no dollars. */
function callCostOf(e: RawCostEvent): number | undefined {
  if (e.type === "LLMRequestCompleted" && e.priceSource === "unknown") return undefined;
  return fin(e.costUsd);
}

/** The attributed items of one run: its calls plus the `unattributed` remainder of the stored total. */
function itemsOfRun(run: CostRunRow, events: readonly RawCostEvent[]): Item[] {
  const exchanges = events.filter((e) => e.type === "LLMExchangeEmitted");
  const source = exchanges.length > 0 ? exchanges : events.filter((e) => e.type === "LLMRequestCompleted");
  const day = dayOf(run.startedAt);
  const items: Item[] = source.map((e) => {
    const tokensIn = fin(e.tokensIn) ?? 0;
    const tokensOut = fin(e.tokensOut) ?? 0;
    const cacheReadTokens = fin(e.cacheReadTokens ?? null) ?? 0;
    const cacheWriteTokens = fin(e.cacheWriteTokens ?? null) ?? 0;
    const cost = callCostOf(e);
    return {
      runId: run.runId,
      agentId: run.agentId,
      day,
      purpose: e.purpose && e.purpose.length > 0 ? e.purpose : UNATTRIBUTED_PURPOSE,
      model: modelKey(e.provider ?? run.provider, e.model ?? run.model),
      calls: 1,
      tokensIn,
      tokensOut,
      // A completed call with no split still has a total.
      tokens: tokensIn + tokensOut > 0 ? tokensIn + tokensOut : (fin(e.tokensTotal) ?? 0),
      cacheReadTokens,
      cacheWriteTokens,
      estimatedCacheSavingsUsd: estimateCallCacheSavingsUsd({
        tokensIn,
        tokensOut,
        cacheReadTokens,
        costUsd: cost,
      }),
      costUsd: cost ?? 0,
      complete: cost !== undefined && run.costComplete,
    };
  });
  const attributedUsd = items.reduce((s, i) => s + i.costUsd, 0);
  const attributedTokens = items.reduce((s, i) => s + i.tokens, 0);
  const remainderUsd = run.costUsd - attributedUsd;
  const remainderTokens = run.tokensUsed - attributedTokens;
  if (remainderUsd > EPSILON_USD || remainderTokens > 0) {
    items.push({
      runId: run.runId,
      agentId: run.agentId,
      day,
      purpose: UNATTRIBUTED_PURPOSE,
      model: modelKey(run.provider, run.model),
      calls: 0,
      tokensIn: 0,
      tokensOut: 0,
      tokens: Math.max(0, remainderTokens),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCacheSavingsUsd: 0,
      costUsd: Math.max(0, remainderUsd),
      complete: run.costComplete,
    });
  }
  // A run whose calls are all unpriced still marks every one of its items partial through `complete`.
  return items;
}

function bucketsOf(items: readonly Item[], keyOf: (i: Item) => string, labels?: ReadonlyMap<string, string>): CostBucket[] {
  const acc = new Map<
    string,
    {
      calls: number;
      runs: Set<string>;
      tin: number;
      tout: number;
      tok: number;
      cacheRead: number;
      cacheWrite: number;
      cacheSavingsUsd: number;
      usd: number;
      complete: boolean;
    }
  >();
  for (const i of items) {
    const k = keyOf(i);
    const b = acc.get(k) ?? {
      calls: 0,
      runs: new Set<string>(),
      tin: 0,
      tout: 0,
      tok: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheSavingsUsd: 0,
      usd: 0,
      complete: true,
    };
    b.calls += i.calls;
    b.runs.add(i.runId);
    b.tin += i.tokensIn;
    b.tout += i.tokensOut;
    b.tok += i.tokens;
    b.cacheRead += i.cacheReadTokens;
    b.cacheWrite += i.cacheWriteTokens;
    b.cacheSavingsUsd += i.estimatedCacheSavingsUsd;
    b.usd += i.costUsd;
    if (!i.complete) b.complete = false;
    acc.set(k, b);
  }
  return [...acc.entries()].map(([key, b]) => {
    const label = labels?.get(key);
    return {
      key,
      ...(label !== undefined ? { label } : {}),
      calls: b.calls,
      runs: b.runs.size,
      tokensIn: b.tin,
      tokensOut: b.tout,
      tokens: b.tok,
      cacheReadTokens: b.cacheRead,
      cacheWriteTokens: b.cacheWrite,
      estimatedCacheSavingsUsd: b.cacheSavingsUsd,
      costUsd: b.usd,
      costComplete: b.complete,
    };
  });
}

const bySpend = (a: CostBucket, b: CostBucket): number => b.costUsd - a.costUsd || b.tokens - a.tokens || a.key.localeCompare(b.key);

/** Group events by run id. */
function eventsByRun(events: readonly RawCostEvent[]): Map<string, RawCostEvent[]> {
  const m = new Map<string, RawCostEvent[]>();
  for (const e of events) {
    const list = m.get(e.runId);
    if (list) list.push(e);
    else m.set(e.runId, [e]);
  }
  return m;
}

/** `GET /api/runs/:id/cost-breakdown` response. */
export interface RunCostBreakdown {
  readonly runId: string;
  /** The run in one bucket: its stored total, attributed in full. */
  readonly totals: CostBucket;
  readonly byPurpose: readonly CostBucket[];
  readonly byModel: readonly CostBucket[];
  /** Where the calls came from: `exchanges` (purpose recorded), `completed` (no purpose) or `none` (total only). */
  readonly source: "exchanges" | "completed" | "none";
}

/** One run's breakdown by purpose and model. */
export function runCostBreakdownOf(run: CostRunRow, events: readonly RawCostEvent[]): RunCostBreakdown {
  const items = itemsOfRun(run, events);
  const hasExchange = events.some((e) => e.type === "LLMExchangeEmitted");
  const hasCompleted = events.some((e) => e.type === "LLMRequestCompleted");
  return {
    runId: run.runId,
    totals: bucketsOf(items, () => run.runId)[0] ?? emptyBucket(run.runId),
    byPurpose: bucketsOf(items, (i) => i.purpose).sort(bySpend),
    byModel: bucketsOf(items, (i) => i.model).sort(bySpend),
    source: hasExchange ? "exchanges" : hasCompleted ? "completed" : "none",
  };
}

function emptyBucket(key: string): CostBucket {
  return {
    key,
    calls: 0,
    runs: 0,
    tokensIn: 0,
    tokensOut: 0,
    tokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedCacheSavingsUsd: 0,
    costUsd: 0,
    costComplete: true,
  };
}

/** `GET /api/costs/rollup` response. */
export interface CostRollup {
  /** Days back from now the window covers. */
  readonly days: number;
  readonly agentId?: string;
  readonly totals: CostBucket;
  readonly byPurpose: readonly CostBucket[];
  readonly byModel: readonly CostBucket[];
  readonly byAgent: readonly CostBucket[];
  /** Oldest day first. */
  readonly byDay: readonly CostBucket[];
  readonly sample: {
    /** Runs read. */
    readonly runs: number;
    /** Most runs one request reads; `capped` says older runs in the window were left out. */
    readonly limit: number;
    readonly capped: boolean;
  };
  readonly generatedAt: number;
}

/** Fold runs and their cost events into the rollup. */
export function rollupOf(input: {
  readonly runs: readonly CostRunRow[];
  readonly events: readonly RawCostEvent[];
  readonly days: number;
  readonly agentId?: string;
  readonly limit: number;
  readonly capped: boolean;
  readonly agentNames?: ReadonlyMap<string, string>;
  readonly now: number;
}): CostRollup {
  const byRun = eventsByRun(input.events);
  const items = input.runs.flatMap((r) => itemsOfRun(r, byRun.get(r.runId) ?? []));
  return {
    days: input.days,
    ...(input.agentId ? { agentId: input.agentId } : {}),
    totals: bucketsOf(items, () => "total")[0] ?? emptyBucket("total"),
    byPurpose: bucketsOf(items, (i) => i.purpose).sort(bySpend),
    byModel: bucketsOf(items, (i) => i.model).sort(bySpend),
    byAgent: bucketsOf(items, (i) => i.agentId, input.agentNames).sort(bySpend),
    byDay: bucketsOf(items, (i) => i.day).sort((a, b) => a.key.localeCompare(b.key)),
    sample: { runs: input.runs.length, limit: input.limit, capped: input.capped },
    generatedAt: input.now,
  };
}
