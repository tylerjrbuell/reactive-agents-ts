/**
 * C5 RunAssessment projection for Cortex runs (`GET /api/runs/:runId/assessment`).
 *
 * Delegates directly to `@reactive-agents/core`'s `deriveRunAssessment` so
 * every metric follows the honest-claims law (`null` when absent, never
 * fabricated). Legacy runs lacking receipt and terminal trace facts return
 * `evaluated: false`.
 */
import {
  deriveRunAssessment,
  type RunAssessmentContract,
  type RunAssessmentOutcome,
  type RunAssessmentVerdict,
} from "@reactive-agents/core";
import { isModelTier, type ModelTier } from "@reactive-agents/reasoning";

/** Minimal stored run row fields needed to project C5 RunAssessment facts. */
export interface RunAssessmentRowLike {
  readonly status?: string | null;
  readonly started_at?: number | null;
  readonly completed_at?: number | null;
  readonly iteration_count?: number | null;
  readonly tokens_used?: number | null;
  readonly cost_usd?: number | null;
  readonly strategy?: string | null;
  readonly launch_params_json?: string | null;
}

/** Minimal stored event shape read from `CortexStoreService.getRunEvents`. */
export interface RunAssessmentEventLike {
  readonly type: string;
  readonly payload: string | Record<string, unknown>;
}

/** API response payload for `GET /api/runs/:runId/assessment`. */
export interface CortexRunAssessmentResult {
  readonly evaluated: boolean;
  readonly assessment: RunAssessmentContract;
  readonly strategy: string | null;
  readonly tierProfile: ModelTier | null;
}

const VALID_VERDICTS: ReadonlySet<string> = new Set([
  "tool-grounded",
  "partially-grounded",
  "ungrounded",
  "abstained",
  "failed",
]);

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function asFiniteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function mapRunStatusToOutcome(status: string | null | undefined): RunAssessmentOutcome | null {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "aborted" || status === "stopped" || status === "cancelled") return "aborted";
  if (status === "partial") return "partial";
  return null;
}

function extractStrategyAndTier(
  runRow: RunAssessmentRowLike | null,
  events: readonly RunAssessmentEventLike[],
): { readonly strategy: string | null; readonly tierProfile: ModelTier | null } {
  const launch = runRow?.launch_params_json ? asRecord(runRow.launch_params_json) : null;
  let strategy: string | null =
    (typeof runRow?.strategy === "string" && runRow.strategy.trim() ? runRow.strategy.trim() : null) ??
    (typeof launch?.strategy === "string" && launch.strategy.trim() ? launch.strategy.trim() : null);

  let tierProfile: ModelTier | null =
    typeof launch?.tierProfile === "string" && isModelTier(launch.tierProfile.trim().toLowerCase())
      ? (launch.tierProfile.trim().toLowerCase() as ModelTier)
      : null;

  for (const ev of events) {
    const p = asRecord(ev.payload);
    if (!p) continue;
    if (!strategy && typeof p.strategy === "string" && p.strategy.trim()) {
      strategy = p.strategy.trim();
    }
    if (!tierProfile) {
      const candidate =
        typeof p.tierProfile === "string"
          ? p.tierProfile
          : typeof p.tier === "string"
            ? p.tier
            : asRecord(p.config)?.tierProfile;
      if (typeof candidate === "string" && isModelTier(candidate.trim().toLowerCase())) {
        tierProfile = candidate.trim().toLowerCase() as ModelTier;
      }
    }
  }

  return { strategy, tierProfile };
}

/**
 * Derive a C5 {@link RunAssessmentContract} from stored Cortex run facts,
 * events, and receipt. Pure and deterministic.
 */
export function buildRunAssessment(input: {
  readonly runId: string;
  readonly runRow: RunAssessmentRowLike | null;
  readonly events: readonly RunAssessmentEventLike[];
  readonly storedReceipt: unknown;
}): CortexRunAssessmentResult {
  const { runId, runRow, events } = input;
  const storedReceipt = asRecord(input.storedReceipt);
  const { strategy, tierProfile } = extractStrategyAndTier(runRow, events);

  const rowOutcome = mapRunStatusToOutcome(runRow?.status);
  const completedEvent = events.find((e) => e.type === "AgentCompleted" || e.type === "TaskFailed");
  const completedPayload = completedEvent ? asRecord(completedEvent.payload) : null;
  const eventOutcome: RunAssessmentOutcome | null =
    completedEvent?.type === "TaskFailed"
      ? "failed"
      : completedEvent?.type === "AgentCompleted"
        ? completedPayload?.success === false
          ? "failed"
          : "completed"
        : null;

  const outcome = rowOutcome ?? eventOutcome;
  const durationMs =
    typeof runRow?.started_at === "number" &&
    typeof runRow?.completed_at === "number" &&
    runRow.completed_at >= runRow.started_at
      ? runRow.completed_at - runRow.started_at
      : asFiniteNum(completedPayload?.durationMs);
  const iterations =
    typeof runRow?.iteration_count === "number" && runRow.iteration_count > 0
      ? runRow.iteration_count
      : asFiniteNum(completedPayload?.iterations);

  const trace =
    outcome !== null
      ? {
          outcome,
          ...(durationMs !== null ? { durationMs } : {}),
          ...(iterations !== null ? { iterations } : {}),
        }
      : null;

  const receiptVerdictRaw = typeof storedReceipt?.verdict === "string" ? storedReceipt.verdict : null;
  const receiptVerdict =
    receiptVerdictRaw && VALID_VERDICTS.has(receiptVerdictRaw)
      ? (receiptVerdictRaw as RunAssessmentVerdict)
      : null;

  const toolsUsedArr = Array.isArray(storedReceipt?.toolsUsed) ? storedReceipt.toolsUsed : null;
  const deliverablesArr = Array.isArray(storedReceipt?.deliverables) ? storedReceipt.deliverables : null;
  const producedCount = deliverablesArr
    ? deliverablesArr.filter((d) => asRecord(d)?.status === "produced").length
    : asFiniteNum(storedReceipt?.deliverablesProduced);
  const missingCount = deliverablesArr
    ? deliverablesArr.filter((d) => asRecord(d)?.status === "missing").length
    : asFiniteNum(storedReceipt?.deliverablesMissing);

  const receipt =
    receiptVerdict !== null
      ? {
          verdict: receiptVerdict,
          confidence: asFiniteNum(storedReceipt?.confidence),
          toolsUsedCount:
            asFiniteNum(storedReceipt?.toolsUsedCount) ?? (toolsUsedArr ? toolsUsedArr.length : null),
          toolCallsOk: asFiniteNum(storedReceipt?.toolCallsOk),
          toolCallsFailed: asFiniteNum(storedReceipt?.toolCallsFailed),
          deliverablesProduced: producedCount,
          deliverablesMissing: missingCount,
          interventionsCount: asFiniteNum(storedReceipt?.interventionsCount),
        }
      : null;

  const totalTokens =
    typeof runRow?.tokens_used === "number" && runRow.tokens_used > 0 ? runRow.tokens_used : null;
  const costUsd =
    typeof runRow?.cost_usd === "number" && runRow.cost_usd > 0 ? runRow.cost_usd : null;
  const btps =
    totalTokens !== null || costUsd !== null
      ? {
          totalBilledTokens: totalTokens,
          solvedTasks: outcome === "completed" ? 1 : outcome === "failed" ? 0 : null,
          estimatedCostUsd: costUsd,
        }
      : null;

  const assessment = deriveRunAssessment({
    runId,
    trace,
    receipt,
    ledger: null,
    btps,
  });

  const evaluated = assessment.missingSources.length < 4 && (receipt !== null || trace !== null);

  return {
    evaluated,
    assessment,
    strategy,
    tierProfile,
  };
}
