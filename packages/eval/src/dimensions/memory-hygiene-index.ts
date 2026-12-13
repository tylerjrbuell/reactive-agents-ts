import { Effect } from "effect";
import type { DimensionScore } from "../types/eval-result.js";
import type {
  EvalRunLedger,
  MemoryHygieneProjection,
} from "../types/ledger-projection.js";
import { canonicalArgsKey } from "./context-efficiency-ratio.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const MEMORY_TOOL_PATTERN = /^(memory[-_]|recall$|scratchpad[-_]|checkpoint$)/i;
const MEMORY_WRITE_PATTERN = /^(memory[-_](store|write|save|put|set|upsert)|scratchpad[-_]write|checkpoint)$/i;

function isMemoryTool(toolName: string | undefined): boolean {
  return toolName !== undefined && MEMORY_TOOL_PATTERN.test(toolName);
}

function isMemoryWriteTool(toolName: string | undefined): boolean {
  return toolName !== undefined && MEMORY_WRITE_PATTERN.test(toolName);
}

// ─── Pure Projection ──────────────────────────────────────────────────────────

/**
 * Project the Memory Hygiene Index dimension purely from a RunLedger.
 *
 * Evaluates retained-state and grounding cleanliness across three ledger signals:
 * 1. **Claim grounding** — `claim` entries with `grounded: true` vs `grounded: false`
 *    (unchecked claims with `grounded === undefined` are neither credited nor penalized).
 * 2. **Memory/recall tool hygiene** — unique successful memory/recall operations vs
 *    failed memory operations and duplicate identical memory writes.
 * 3. **Compacted-ref resolvability** — `compaction-marker.droppedRefs` backed by a
 *    known `storedKey` or `toolCallId` in the ledger vs orphaned/unresolvable refs.
 *
 * Edge cases:
 * - Empty ledger or zero memory/grounding/ref checks → score `1.0`, `hasData: false`.
 *
 * @param ledger - Append-only RunLedger entries from an agent execution
 * @returns Normalized DimensionScore in [0, 1] with full hygiene breakdown
 */
export function projectMemoryHygieneIndex(
  ledger: EvalRunLedger,
): MemoryHygieneProjection {
  let groundedClaims = 0;
  let ungroundedClaims = 0;
  let cleanMemoryOps = 0;
  let failedMemoryOps = 0;
  let duplicateMemoryWrites = 0;

  const knownRefs = new Set<string>();
  const droppedRefs = new Set<string>();
  const seenMemoryWrites = new Set<string>();
  const duplicateWriteCallIds = new Set<string>();

  for (const entry of ledger) {
    switch (entry.kind) {
      case "claim": {
        if (entry.grounded === true) groundedClaims += 1;
        else if (entry.grounded === false) ungroundedClaims += 1;
        break;
      }
      case "tool-invocation": {
        if (entry.toolCallId !== undefined) knownRefs.add(entry.toolCallId);
        if (isMemoryWriteTool(entry.toolName)) {
          const writeKey = `${entry.toolName}:${canonicalArgsKey(entry.args)}`;
          if (seenMemoryWrites.has(writeKey)) {
            duplicateMemoryWrites += 1;
            if (entry.toolCallId !== undefined) {
              duplicateWriteCallIds.add(entry.toolCallId);
            }
          } else {
            seenMemoryWrites.add(writeKey);
          }
        }
        break;
      }
      case "tool-result": {
        if (entry.storedKey !== undefined) knownRefs.add(entry.storedKey);
        if (entry.toolCallId !== undefined) knownRefs.add(entry.toolCallId);

        if (
          entry.harnessAuthored !== true &&
          entry.refused !== true &&
          isMemoryTool(entry.toolName)
        ) {
          if (!entry.success) {
            failedMemoryOps += 1;
          } else if (
            entry.toolCallId === undefined ||
            !duplicateWriteCallIds.has(entry.toolCallId)
          ) {
            cleanMemoryOps += 1;
          }
        }
        break;
      }
      case "compaction-marker": {
        for (const ref of entry.droppedRefs) droppedRefs.add(ref);
        break;
      }
      default:
        break;
    }
  }

  let resolvableDroppedRefs = 0;
  let unresolvableDroppedRefs = 0;
  for (const ref of droppedRefs) {
    if (knownRefs.has(ref)) resolvableDroppedRefs += 1;
    else unresolvableDroppedRefs += 1;
  }

  const cleanChecks = groundedClaims + cleanMemoryOps + resolvableDroppedRefs;
  const violations =
    ungroundedClaims +
    failedMemoryOps +
    duplicateMemoryWrites +
    unresolvableDroppedRefs;
  const totalChecks = cleanChecks + violations;
  const hasData = totalChecks > 0;
  const score = hasData ? Math.max(0, Math.min(1, cleanChecks / totalChecks)) : 1;

  const details = hasData
    ? `Hygiene: ${cleanChecks}/${totalChecks} clean (grounded=${groundedClaims}, ungrounded=${ungroundedClaims}, memOps=${cleanMemoryOps}, memFail=${failedMemoryOps}, dupWrites=${duplicateMemoryWrites}, resolvableRefs=${resolvableDroppedRefs}, orphanRefs=${unresolvableDroppedRefs})`
    : "No memory, grounding, or ref-retention events observed (0/0)";

  return {
    score: {
      dimension: "memory-hygiene-index",
      score,
      details,
    },
    breakdown: {
      groundedClaims,
      ungroundedClaims,
      cleanMemoryOps,
      failedMemoryOps,
      duplicateMemoryWrites,
      resolvableDroppedRefs,
      unresolvableDroppedRefs,
      cleanChecks,
      violations,
      totalChecks,
      hasData,
    },
  };
}

// ─── Effect Scorer ────────────────────────────────────────────────────────────

/**
 * Score the Memory Hygiene Index dimension from a RunLedger within Effect.
 *
 * @param params - RunLedger entries and optional case identifier
 * @returns Effect producing a deterministic DimensionScore in [0, 1]
 */
export const scoreMemoryHygieneIndex = (params: {
  readonly ledger: EvalRunLedger;
  readonly caseId?: string;
}): Effect.Effect<DimensionScore> =>
  Effect.sync(() => projectMemoryHygieneIndex(params.ledger).score);
