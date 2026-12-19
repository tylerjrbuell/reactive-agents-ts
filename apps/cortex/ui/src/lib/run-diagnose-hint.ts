/**
 * Pure helper for the compact `rax-diagnose` attribution hint card on `/runs`.
 *
 * Strictly honest: reads only existing `RunRow` status/ending fields already
 * returned by `GET /api/runs`. Never fabricates a root cause — instead points
 * directly to the failing/soft-fail run view and the exact `rax-diagnose cause`
 * CLI command.
 */
import { runNameOf, runRowStatus, type RunRow } from "./runs-table.js";

/** Minimum `RunRow` fields needed to evaluate diagnosis hints. */
export type DiagnosableRunInput = Pick<
  RunRow,
  "runId" | "agentId" | "status" | "ending" | "displayName" | "agentRecordName" | "chatSessionName" | "startedAt"
>;

/** Summary rendered by `RunDiagnoseHintCard.svelte` when failed/soft-fail runs exist. */
export interface RunDiagnoseHint {
  readonly totalCount: number;
  readonly failedCount: number;
  readonly softFailCount: number;
  readonly latestRunId: string;
  readonly latestLabel: string;
  readonly latestIsSoftFail: boolean;
  readonly headline: string;
  readonly command: string;
  readonly runHref: string;
}

/** True when a run ended as a soft failure (`abstained` or `partial`). */
export function isSoftFailRun(row: Pick<RunRow, "ending">): boolean {
  return row.ending === "abstained" || row.ending === "partial";
}

/** True when a run is a hard failure or soft failure worth attributing via `rax-diagnose`. */
export function isDiagnosableRun(row: Pick<RunRow, "status" | "ending">): boolean {
  return isSoftFailRun(row) || runRowStatus(row).tone === "failed";
}

/**
 * Summarize failed and soft-fail runs for the compact `/runs` attribution card.
 * Returns `null` when all visible runs completed cleanly (or are still running/stopped).
 */
export function summarizeDiagnoseHint(runs: readonly DiagnosableRunInput[]): RunDiagnoseHint | null {
  let failedCount = 0;
  let softFailCount = 0;
  let latest: DiagnosableRunInput | null = null;

  for (const row of runs) {
    const soft = isSoftFailRun(row);
    const hard = !soft && runRowStatus(row).tone === "failed";
    if (!soft && !hard) continue;

    if (soft) softFailCount += 1;
    else failedCount += 1;

    if (latest === null || row.startedAt > latest.startedAt) {
      latest = row;
    }
  }

  if (latest === null) return null;

  const totalCount = failedCount + softFailCount;
  const parts: string[] = [];
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (softFailCount > 0) parts.push(`${softFailCount} soft-fail`);

  return {
    totalCount,
    failedCount,
    softFailCount,
    latestRunId: latest.runId,
    latestLabel: runNameOf(latest as RunRow),
    latestIsSoftFail: isSoftFailRun(latest),
    headline: `${parts.join(", ")} ${totalCount === 1 ? "run" : "runs"} available to diagnose`,
    command: `rax-diagnose cause ${latest.runId}`,
    runHref: `/run/${encodeURIComponent(latest.runId)}`,
  };
}
