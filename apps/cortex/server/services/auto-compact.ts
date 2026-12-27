/**
 * Pre-turn automatic context compaction for Cortex chat sessions (Wave B2 — Item 342).
 *
 * Enabled by default (`autoCompact !== false`). Before a new turn runs, evaluates the
 * session's latest context reading against the effective *input* budget (`window - outputBudget`)
 * and triggers compaction around 78% utilization (75–80% band), preserving pinned tools,
 * active skills, and structured summary facts.
 */
import type { CortexDb } from "../db/toolset-queries.js";
import { compactableTurns, latestWindowedContext } from "../db/chat-queries.js";
import type { StoredCompaction } from "./chat-turn-trace.js";

/** Default input-budget threshold (%) at which auto-compact runs automatically before a turn. */
export const DEFAULT_AUTO_COMPACT_THRESHOLD_PCT = 78;

/** Default items preserved across compaction, reported in the glass-box compaction pill. */
export const AUTO_COMPACT_KEPT_ITEMS: readonly string[] = [
  "pinned tools",
  "skills",
  "facts",
] as const;

/**
 * Compute effective input token budget (`window - outputBudget`).
 * Mirrors `computeInputBudget` in `apps/cortex/ui/src/lib/chat-compaction.ts`.
 */
export function computeInputBudget(windowTokens: number, maxOutputTokens = 0): number {
  const safeWindow = Math.max(1024, Math.round(windowTokens));
  const outputReserve =
    maxOutputTokens > 0
      ? Math.min(Math.round(maxOutputTokens), Math.floor(safeWindow * 0.25))
      : Math.min(4096, Math.floor(safeWindow * 0.15));
  return Math.max(1024, safeWindow - outputReserve);
}

/** Input to {@link shouldAutoCompact}. */
export interface AutoCompactCheckInput {
  readonly autoCompact?: boolean | undefined;
  readonly tokensUsed?: number | undefined;
  readonly windowTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly compactableCount: number;
  readonly thresholdPct?: number | undefined;
}

/** Result of evaluating whether a chat session should auto-compact before its next turn. */
export interface AutoCompactDecision {
  readonly trigger: boolean;
  readonly inputBudget: number;
  readonly inputUtilizationPct: number;
}

/** Pure decision rule: trigger auto-compact when enabled (default ON) and input utilization >= threshold. */
export function shouldAutoCompact(input: AutoCompactCheckInput): AutoCompactDecision {
  const threshold = input.thresholdPct ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PCT;
  if (input.autoCompact === false) {
    return { trigger: false, inputBudget: 0, inputUtilizationPct: 0 };
  }
  const windowTokens =
    typeof input.windowTokens === "number" && Number.isFinite(input.windowTokens) && input.windowTokens > 0
      ? input.windowTokens
      : 0;
  const tokensUsed =
    typeof input.tokensUsed === "number" && Number.isFinite(input.tokensUsed) && input.tokensUsed > 0
      ? input.tokensUsed
      : 0;
  if (windowTokens === 0 || tokensUsed === 0 || input.compactableCount <= 0) {
    return { trigger: false, inputBudget: 0, inputUtilizationPct: 0 };
  }
  const inputBudget = computeInputBudget(windowTokens, input.maxOutputTokens ?? 0);
  const inputUtilizationPct = Math.round((tokensUsed / inputBudget) * 100);
  return {
    trigger: inputUtilizationPct >= threshold,
    inputBudget,
    inputUtilizationPct,
  };
}

/** Outcome returned when pre-turn auto-compact ran successfully. */
export interface AutoCompactResult {
  readonly compacted: number;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly kept: readonly string[];
  readonly reason: "auto-compact";
}

/**
 * Evaluate whether `sessionId` should auto-compact before its next turn, and run `runCompact`
 * if so. Never throws: if the utility summarizer fails, the turn proceeds uncompacted rather
 * than blocking the user.
 */
export async function maybeAutoCompactBeforeTurn(params: {
  readonly db: CortexDb;
  readonly sessionId: string;
  readonly cfg: Readonly<Record<string, unknown>>;
  readonly runCompact: () => Promise<{
    readonly compacted: number;
    readonly compaction?: StoredCompaction;
  }>;
  readonly thresholdPct?: number | undefined;
}): Promise<AutoCompactResult | undefined> {
  const autoCompact = params.cfg.autoCompact !== false;
  if (!autoCompact) return undefined;
  const latest = latestWindowedContext(params.db, params.sessionId);
  if (!latest || !latest.windowTokens) return undefined;
  const compactable = compactableTurns(params.db, params.sessionId, 0);
  const maxOutputTokens =
    typeof params.cfg.maxTokens === "number" && Number.isFinite(params.cfg.maxTokens)
      ? params.cfg.maxTokens
      : 0;
  const decision = shouldAutoCompact({
    autoCompact,
    tokensUsed: latest.tokensUsed,
    windowTokens: latest.windowTokens,
    maxOutputTokens,
    compactableCount: compactable.length,
    thresholdPct: params.thresholdPct,
  });
  if (!decision.trigger) return undefined;
  try {
    const res = await params.runCompact();
    if (res.compacted <= 0) return undefined;
    return {
      compacted: res.compacted,
      tokensBefore: res.compaction?.tokensBefore ?? latest.tokensUsed,
      tokensAfter: res.compaction?.tokensAfter ?? 0,
      kept: AUTO_COMPACT_KEPT_ITEMS,
      reason: "auto-compact",
    };
  } catch {
    return undefined;
  }
}
