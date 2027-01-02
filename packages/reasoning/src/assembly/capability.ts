import { resolveHarnessConfig, type ResolvedHarness } from "../harness-config.js";

export type Tier = "local" | "mid" | "large" | "frontier";

export interface CapabilityInput {
  window: number;
  outputBudget: number;
  dialect: "native-fc" | "text-parse" | "none";
  tier: Tier;
  /** Resolved harness config; absent ⇒ env/default resolution (see Task 3 fallback rule). */
  readonly harness?: ResolvedHarness;
}

export interface ResolvedCapability {
  readonly window: number;
  readonly outputBudget: number;
  readonly dialect: CapabilityInput["dialect"];
  readonly tier: Tier;
  /**
   * Chars one tool result may take ({@link toolResultBudget}). The projection
   * applies it only to a result that was never sized at act time (a carried
   * thread). It does not drive compaction: `compactHistoryStage` has its own
   * whole-thread trigger.
   */
  readonly recencyBudgetChars: number;
}

const BUCKETS = [8192, 16384, 32768, 65536, 131072] as const;

/**
 * Demand-driven Ollama num_ctx. Monotone within a run: Ollama reloads the model
 * when num_ctx changes, so the window only ever GROWS (highWater), and never
 * past the model's ceiling. Opt-in via HarnessConfig.numCtxPolicy = "demand"
 * (see kernel/capabilities/reason/think.ts, D-2026-07-30-I).
 */
export function nextNumCtx(
  assembledPromptTokens: number,
  outputBudget: number,
  highWater: number | undefined,
  ceiling: number | undefined,
): number {
  const need = assembledPromptTokens + outputBudget + 1024; // headroom
  const bucket = BUCKETS.find((b) => b >= need) ?? BUCKETS[BUCKETS.length - 1];
  const grown = Math.max(bucket, highWater ?? 0);
  return ceiling !== undefined ? Math.min(grown, ceiling) : grown;
}

/** Share of the window a single tool result may occupy. */
export const RECENCY_BUDGET_INPUT_FRACTION = 0.25;

/** Absolute upper bound (chars) on `recencyBudgetCharsForWindow`. */
export const RECENCY_BUDGET_CAP_CHARS = 32_000;

/** Floor (chars) for tiny or degenerate test windows. */
export const MIN_RECENCY_BUDGET_CHARS = 1_200;

/**
 * Chars of tool evidence a prompt may carry in full: 25% of the window at 4
 * chars/token, capped at 32,000 chars. Shared by {@link toolResultBudget} and
 * plan-execute's prior-step data (`strategies/planning/prior-results.ts`).
 */
export function recencyBudgetCharsForWindow(window: number): number {
  const scaled = Math.floor(window * RECENCY_BUDGET_INPUT_FRACTION * 4);
  const floor = Math.min(MIN_RECENCY_BUDGET_CHARS, Math.floor(Math.max(0, window) * 0.35 * 4));
  return Math.min(RECENCY_BUDGET_CAP_CHARS, Math.max(floor, scaled));
}

/** Window (tokens) the projection assumes when the profile names none. */
export const DEFAULT_PROJECTION_WINDOW = 32_768;

/** Output reserve (tokens) the projection's capability is resolved with. */
export const PROJECTION_OUTPUT_BUDGET = 2000;

/**
 * Chars one tool result may take in the conversation. The one limit: act time
 * sizes a result against it once, and the projection uses it for a result act
 * time never saw. The user's `resultCompression.budget` wins, then a harness
 * pin, then the window share. The output reserve is left out because it changes
 * from turn to turn, and a limit that moves would rewrite history.
 */
export function toolResultBudget(
  windowTokens: number = DEFAULT_PROJECTION_WINDOW,
  userBudget?: number,
  harness: ResolvedHarness = resolveHarnessConfig(),
): number {
  const set = [userBudget, harness.toolResultBudgetChars, harness.recencyBudgetChars].find(
    (n) => n !== undefined && Number.isFinite(n) && n > 0,
  );
  return set ?? recencyBudgetCharsForWindow(windowTokens);
}

export function resolveCapability(input: CapabilityInput): ResolvedCapability {
  return { ...input, recencyBudgetChars: toolResultBudget(input.window, undefined, input.harness) };
}
