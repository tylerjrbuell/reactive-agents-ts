/**
 * The receipt behind an answer's flag. The rules for WHEN an answer is flagged are ui-core's
 * (`answerFlagOf`, over fields the receipt already carries); this file only gets the receipt.
 *
 * A live chat turn brings its receipt from the stream. A reloaded turn and a desk run have only a
 * run id, so the stored copy is read once per run id and kept: a long transcript must not read
 * the same run twice. A run that has no receipt yet is asked again on the next call (a receipt
 * can land just after the run ends), never remembered as "none".
 */
import { fetchRunReceipt, type RunReceiptResult } from "$lib/run-receipt.js";

const kept = new Map<string, Record<string, unknown>>();
const inFlight = new Map<string, Promise<RunReceiptResult>>();

/**
 * The stored receipt of a run, or `null` when the run has none (yet). Callers for one run id that
 * overlap share one request. A failed read rejects and keeps nothing.
 */
export async function storedReceiptOf(
  runId: string,
  read: (runId: string) => Promise<RunReceiptResult> = fetchRunReceipt,
): Promise<Record<string, unknown> | null> {
  const have = kept.get(runId);
  if (have !== undefined) return have;
  const shared = inFlight.get(runId) ?? read(runId);
  inFlight.set(runId, shared);
  try {
    const result = await shared;
    if (result.receipt !== null) kept.set(runId, result.receipt);
    return result.receipt;
  } finally {
    inFlight.delete(runId);
  }
}

/** Forget every kept receipt (tests). */
export function clearStoredReceipts(): void {
  kept.clear();
  inFlight.clear();
}
