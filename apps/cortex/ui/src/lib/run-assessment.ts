/**
 * Client & view-model helpers for C5 `RunAssessment` (`GET /api/runs/:runId/assessment`)
 * and Strategy / Tier Profile explainability on `/run/[runId]` & the unified Inspector.
 */
import { receiptViewOf } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "./constants.js";

/** C5 RunAssessment payload returned by `GET /api/runs/:runId/assessment`. */
export interface RunAssessmentPayload {
  readonly schemaVersion: "c5-run-assessment.v1";
  readonly runId: string;
  readonly assessedAt: string | null;
  readonly outcome: "completed" | "failed" | "aborted" | "partial" | "unknown";
  readonly receiptVerdict: "tool-grounded" | "partially-grounded" | "ungrounded" | "abstained" | "failed" | null;
  readonly receiptConfidence: number | null;
  readonly durationMs: number | null;
  readonly iterations: number | null;
  readonly toolCalls: {
    readonly ok: number | null;
    readonly failed: number | null;
    readonly total: number | null;
    readonly distinctUsed: number | null;
  };
  readonly deliverables: {
    readonly produced: number | null;
    readonly missing: number | null;
    readonly complete: boolean | null;
  };
  readonly efficiency: {
    readonly totalBilledTokens: number | null;
    readonly solvedTasks: number | null;
    readonly btps: number | null;
    readonly meanBilledTokens: number | null;
    readonly estimatedCostUsd: number | null;
    readonly prefixHashStable: boolean | null;
    readonly offLedgerLlmCalls: number | null;
  };
  readonly missingSources: readonly string[];
  readonly completeness: "complete" | "partial" | "minimal";
}

/** Honest verification status derived from recorded events/receipt (zero fabricated scores). */
export type RunVerificationStatus = "verified" | "errored" | "skipped";

/** Response envelope from `GET /api/runs/:runId/assessment`. */
export interface RunAssessmentResult {
  readonly evaluated: boolean;
  readonly assessment: RunAssessmentPayload;
  readonly strategy: string | null;
  readonly tierProfile: "local" | "mid" | "large" | "frontier" | null;
  readonly verificationStatus?: RunVerificationStatus;
  readonly entropySeries?: readonly number[];
  readonly trajectoryShape?: string | null;
}

/** Honest badge view for C5 verification status (`verified` / `errored` / `skipped`). */
export function verificationBadgeView(status: RunVerificationStatus | undefined): {
  readonly label: string;
  readonly tone: "ok" | "bad" | "neutral";
} {
  if (status === "verified") return { label: "verified", tone: "ok" };
  if (status === "errored") return { label: "errored", tone: "bad" };
  return { label: "skipped", tone: "neutral" };
}

/**
 * Badge tone for a C5 assessment verdict or outcome. The assessment payload cannot tell a clean
 * tool-backed run from one with an evidence gap, so pass the run's `receipt` when you have it.
 */
export function assessmentBadgeView(
  result: RunAssessmentResult | null,
  receipt?: Readonly<Record<string, unknown>> | null,
): {
  readonly label: string;
  readonly tone: "ok" | "warn" | "bad" | "accent" | "neutral";
} {
  if (!result || !result.evaluated) {
    return { label: "Not evaluated", tone: "neutral" };
  }
  const v = result.assessment.receiptVerdict;
  if (v === "partially-grounded") {
    const view = receiptViewOf(receipt);
    if (view.state === "present" && view.verdict.value === v) {
      return { label: view.verdict.label, tone: view.verdict.tone };
    }
  }
  if (v === "tool-grounded") return { label: "Tool-grounded", tone: "ok" };
  if (v === "partially-grounded") return { label: "Partially grounded", tone: "warn" };
  if (v === "ungrounded") return { label: "Ungrounded", tone: "warn" };
  if (v === "abstained") return { label: "Abstained", tone: "neutral" };
  if (v === "failed") return { label: "Failed", tone: "bad" };

  const o = result.assessment.outcome;
  if (o === "completed") return { label: "Completed", tone: "ok" };
  if (o === "failed") return { label: "Failed", tone: "bad" };
  if (o === "partial") return { label: "Partial", tone: "warn" };
  if (o === "aborted") return { label: "Aborted", tone: "neutral" };
  return { label: "Not evaluated", tone: "neutral" };
}

/** Honest display helper: renders `"Not recorded"` whenever a metric is `null`/`undefined`. */
export function formatOptionalMetric(value: number | null | undefined, suffix = ""): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "Not recorded";
  return suffix ? `${value.toLocaleString("en-US")}${suffix}` : value.toLocaleString("en-US");
}

/** Extract active strategy and model tier profile from run vitals and launchParams (honest null when unrecorded). */
export function extractRunStrategyTier(input: {
  readonly strategy?: string | null;
  readonly switchedStrategy?: string | null;
  readonly launchParams?: Record<string, unknown> | null;
  readonly assessmentTierProfile?: string | null;
}): {
  readonly strategy: string | null;
  readonly switchedStrategy: string | null;
  readonly tierProfile: string | null;
} {
  const lpStrategy =
    typeof input.launchParams?.strategy === "string" && input.launchParams.strategy.trim()
      ? input.launchParams.strategy.trim()
      : null;
  const strategy =
    (typeof input.strategy === "string" && input.strategy.trim() ? input.strategy.trim() : null) ??
    lpStrategy;
  const switchedStrategy =
    typeof input.switchedStrategy === "string" && input.switchedStrategy.trim()
      ? input.switchedStrategy.trim()
      : null;
  const lpTier =
    typeof input.launchParams?.tierProfile === "string" && input.launchParams.tierProfile.trim()
      ? input.launchParams.tierProfile.trim().toLowerCase()
      : null;
  const tierProfile = input.assessmentTierProfile ?? lpTier ?? null;
  return { strategy, switchedStrategy, tierProfile };
}

/** Fetch C5 RunAssessment for a run; returns `null` on 404 or missing run. */
export async function fetchRunAssessment(
  runId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<RunAssessmentResult | null> {
  const res = await fetcher(
    `${baseUrl}/api/runs/${encodeURIComponent(runId)}/assessment`,
    signal ? { signal } : undefined,
  );
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as RunAssessmentResult | null;
  return body && typeof body === "object" && "assessment" in body ? body : null;
}
