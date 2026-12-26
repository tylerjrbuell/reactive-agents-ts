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

/** Minimal stored run row fields needed to project C5 RunAssessment facts (supports both camelCase RunSummary and snake_case DB rows). */
export interface RunAssessmentRowLike {
  readonly status?: string | null;
  readonly started_at?: number | null;
  readonly startedAt?: number | null;
  readonly completed_at?: number | null;
  readonly completedAt?: number | null;
  readonly iteration_count?: number | null;
  readonly iterationCount?: number | null;
  readonly tokens_used?: number | null;
  readonly tokensUsed?: number | null;
  readonly cost_usd?: number | null;
  readonly cost?: number | null;
  readonly strategy?: string | null;
  readonly launch_params_json?: string | null;
  readonly launchParams?: Record<string, unknown> | null;
}

/** Minimal stored event shape read from `CortexStoreService.getRunEvents`. */
export interface RunAssessmentEventLike {
  readonly type: string;
  readonly payload: string | Record<string, unknown>;
}

/** Honest verification status derived from recorded events/receipt (zero fabricated scores). */
export type RunVerificationStatus = "verified" | "errored" | "skipped";

/** API response payload for `GET /api/runs/:runId/assessment`. */
export interface CortexRunAssessmentResult {
  readonly evaluated: boolean;
  readonly assessment: RunAssessmentContract;
  readonly strategy: string | null;
  readonly tierProfile: ModelTier | null;
  readonly verificationStatus: RunVerificationStatus;
  readonly entropySeries: readonly number[];
  readonly trajectoryShape: string | null;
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
  const launch =
    (runRow?.launchParams ? asRecord(runRow.launchParams) : null) ??
    (runRow?.launch_params_json ? asRecord(runRow.launch_params_json) : null);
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
  const startedAt = asFiniteNum(runRow?.startedAt) ?? asFiniteNum(runRow?.started_at);
  const completedAt = asFiniteNum(runRow?.completedAt) ?? asFiniteNum(runRow?.completed_at);
  const durationMs =
    startedAt !== null && completedAt !== null && completedAt >= startedAt
      ? completedAt - startedAt
      : asFiniteNum(completedPayload?.durationMs);
  const rowIterations = asFiniteNum(runRow?.iterationCount) ?? asFiniteNum(runRow?.iteration_count);
  const iterations =
    rowIterations !== null && rowIterations > 0
      ? rowIterations
      : asFiniteNum(completedPayload?.totalIterations) ?? asFiniteNum(completedPayload?.iterations);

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
  const toolCallStats = asRecord(storedReceipt?.toolCallStats);
  const deliverablesArr = Array.isArray(storedReceipt?.deliverables) ? storedReceipt.deliverables : null;
  const producedCount = deliverablesArr
    ? deliverablesArr.filter((d) => {
        const rec = asRecord(d);
        return rec?.status === "produced" || rec?.produced === true;
      }).length
    : asFiniteNum(storedReceipt?.deliverablesProduced);
  const missingCount = deliverablesArr
    ? deliverablesArr.filter((d) => {
        const rec = asRecord(d);
        return rec?.status === "missing" || rec?.produced === false;
      }).length
    : asFiniteNum(storedReceipt?.deliverablesMissing);

  const receipt =
    receiptVerdict !== null
      ? {
          verdict: receiptVerdict,
          confidence: asFiniteNum(storedReceipt?.confidence),
          toolsUsedCount:
            asFiniteNum(storedReceipt?.toolsUsedCount) ?? (toolsUsedArr ? toolsUsedArr.length : null),
          toolCallsOk: asFiniteNum(storedReceipt?.toolCallsOk) ?? asFiniteNum(toolCallStats?.ok),
          toolCallsFailed: asFiniteNum(storedReceipt?.toolCallsFailed) ?? asFiniteNum(toolCallStats?.failed),
          deliverablesProduced: producedCount,
          deliverablesMissing: missingCount,
          interventionsCount:
            asFiniteNum(storedReceipt?.interventionsCount) ??
            (Array.isArray(storedReceipt?.interventions) ? storedReceipt.interventions.length : null),
        }
      : null;

  const rowTokens = asFiniteNum(runRow?.tokensUsed) ?? asFiniteNum(runRow?.tokens_used);
  const totalTokens =
    rowTokens !== null && rowTokens > 0
      ? rowTokens
      : (() => {
          const completedTokens = asFiniteNum(completedPayload?.totalTokens);
          return completedTokens !== null && completedTokens > 0 ? completedTokens : null;
        })();
  const rowCost = asFiniteNum(runRow?.cost) ?? asFiniteNum(runRow?.cost_usd);
  const costUsd = rowCost !== null && rowCost > 0 ? rowCost : null;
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

  // Extract recorded EntropyScored trajectory (honest empty array / null when unrecorded).
  const entropySeries: number[] = [];
  let trajectoryShape: string | null = null;
  let sawVerificationPassed = false;
  let sawVerificationErrored = false;

  for (const ev of events) {
    const p = asRecord(ev.payload);
    if (!p) continue;
    if (ev.type === "EntropyScored") {
      const composite = asFiniteNum(p.composite) ?? asFiniteNum(p.score) ?? asFiniteNum(p.eta);
      if (composite !== null) entropySeries.push(composite);
      const traj = asRecord(p.trajectory);
      const shape =
        (typeof traj?.shape === "string" && traj.shape.trim() ? traj.shape.trim() : null) ??
        (typeof p.trajectoryShape === "string" && p.trajectoryShape.trim() ? p.trajectoryShape.trim() : null);
      if (shape) trajectoryShape = shape;
    } else if (ev.type === "VerificationCompleted") {
      if (p.passed === false || p.status === "errored" || p.status === "failed") {
        sawVerificationErrored = true;
      } else if (p.passed === true || p.status === "verified" || p.status === "passed") {
        sawVerificationPassed = true;
      }
    } else if (ev.type === "VerificationFailed") {
      sawVerificationErrored = true;
    }
  }

  let verificationStatus: RunVerificationStatus = "skipped";
  if (sawVerificationErrored || receiptVerdict === "failed" || outcome === "failed") {
    verificationStatus = "errored";
  } else if (sawVerificationPassed || receiptVerdict === "tool-grounded" || receiptVerdict === "partially-grounded") {
    verificationStatus = "verified";
  }

  return {
    evaluated,
    assessment,
    strategy,
    tierProfile,
    verificationStatus,
    entropySeries,
    trajectoryShape,
  };
}
