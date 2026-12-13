import { Effect } from "effect";
import type { DimensionScore } from "../types/eval-result.js";
import type {
  ContextEfficiencyProjection,
  EvalRunLedger,
} from "../types/ledger-projection.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Deterministic key-sorted JSON serialization for tool argument comparison.
 * Avoids throwing on circular or non-serializable values.
 */
export function canonicalArgsKey(args: Readonly<Record<string, unknown>> | undefined): string {
  if (args === undefined) return "";
  const seen = new WeakSet<object>();
  const normalize = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) return value.map(normalize);
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = normalize(record[key]);
    }
    return sorted;
  };
  return JSON.stringify(normalize(args));
}

// ─── Pure Projection ──────────────────────────────────────────────────────────

/**
 * Project the Context Efficiency Ratio dimension purely from a RunLedger.
 *
 * Measures the ratio of productive context units (executed tool results and
 * activated skills) to total context units plus context churn/waste (evicted
 * compaction refs, truncated result renders, duplicate gather invocations,
 * compaction-no-shrink stalls, and refused/guard-blocked turns).
 *
 * Edge cases:
 * - Empty ledger or zero context units with zero waste → score `1.0`, `hasData: false`.
 * - Zero productive context units with non-zero waste → score `0.0`, `hasData: true`.
 *
 * @param ledger - Append-only RunLedger entries from an agent execution
 * @returns Normalized DimensionScore in [0, 1] with full component breakdown
 */
export function projectContextEfficiencyRatio(
  ledger: EvalRunLedger,
): ContextEfficiencyProjection {
  let executedToolResults = 0;
  let refusedOrGuardCount = 0;
  let skillActivations = 0;
  let gatherDedupSignals = 0;
  let noShrinkCount = 0;
  let exactDuplicateCalls = 0;

  const droppedRefs = new Set<string>();
  const truncatedRefs = new Set<string>();
  const seenInvocations = new Set<string>();

  for (const entry of ledger) {
    switch (entry.kind) {
      case "tool-invocation": {
        const key = `${entry.toolName}:${canonicalArgsKey(entry.args)}`;
        if (seenInvocations.has(key)) {
          exactDuplicateCalls += 1;
        } else {
          seenInvocations.add(key);
        }
        break;
      }
      case "tool-result": {
        if (entry.harnessAuthored === true || entry.refused === true) {
          refusedOrGuardCount += 1;
        } else {
          executedToolResults += 1;
        }
        break;
      }
      case "skill-activated": {
        skillActivations += 1;
        break;
      }
      case "compaction-marker": {
        for (const ref of entry.droppedRefs) droppedRefs.add(ref);
        break;
      }
      case "result-truncated": {
        for (const ref of entry.truncatedRefs) truncatedRefs.add(ref);
        break;
      }
      case "harness-signal": {
        if (entry.signal === "gather-dedup") gatherDedupSignals += 1;
        if (entry.signal === "compaction-no-shrink") noShrinkCount += 1;
        break;
      }
      default:
        break;
    }
  }

  const contextUnits = executedToolResults + skillActivations;
  const droppedRefCount = droppedRefs.size;
  const truncatedRefCount = truncatedRefs.size;
  const redundantCallCount = Math.max(gatherDedupSignals, exactDuplicateCalls);
  const wasteUnits =
    droppedRefCount +
    truncatedRefCount +
    redundantCallCount +
    noShrinkCount +
    refusedOrGuardCount;

  const denominator = contextUnits + wasteUnits;
  const hasData = denominator > 0;
  const score = hasData ? Math.max(0, Math.min(1, contextUnits / denominator)) : 1;

  const details = hasData
    ? `Context units: ${contextUnits}, waste: ${wasteUnits} (dropped=${droppedRefCount}, truncated=${truncatedRefCount}, redundant=${redundantCallCount}, noShrink=${noShrinkCount}, refused=${refusedOrGuardCount})`
    : "No context-producing tool or skill entries observed (0/0)";

  return {
    score: {
      dimension: "context-efficiency-ratio",
      score,
      details,
    },
    breakdown: {
      contextUnits,
      droppedRefCount,
      truncatedRefCount,
      redundantCallCount,
      noShrinkCount,
      refusedOrGuardCount,
      wasteUnits,
      hasData,
    },
  };
}

// ─── Effect Scorer ────────────────────────────────────────────────────────────

/**
 * Score the Context Efficiency Ratio dimension from a RunLedger within Effect.
 *
 * @param params - RunLedger entries and optional case identifier
 * @returns Effect producing a deterministic DimensionScore in [0, 1]
 */
export const scoreContextEfficiencyRatio = (params: {
  readonly ledger: EvalRunLedger;
  readonly caseId?: string;
}): Effect.Effect<DimensionScore> =>
  Effect.sync(() => projectContextEfficiencyRatio(params.ledger).score);
