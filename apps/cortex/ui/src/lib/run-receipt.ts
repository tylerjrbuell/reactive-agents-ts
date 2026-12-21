/**
 * Client of `GET /api/runs/:runId/receipt`: the receipt Cortex kept for a run (graded evidence
 * about how the answer was produced) and what the server's signature check found. Rendering rules
 * are ui-core's (`receiptViewOf`); this file only fetches and says when to fetch again.
 */
import type { ReceiptSignatureState } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "$lib/constants.js";

/** The tag of the run event Cortex writes when it stores a run's receipt (server `run-receipt.ts`). */
export const RUN_RECEIPT_EVENT = "RunReceiptRecorded";

/** A run's stored receipt, or `receipt: null` when the run has none. */
export type RunReceiptResult =
  | {
      readonly receipt: Record<string, unknown>;
      readonly signature: ReceiptSignatureState;
      /** Cortex replaced a secret value in the copy it stored (the route's `reason: "redacted"`). */
      readonly redacted: boolean;
    }
  | { readonly receipt: null };

const SIGNATURES: readonly ReceiptSignatureState[] = ["valid", "invalid", "unsigned"];

/**
 * Fetch a run's receipt. A run with none (an older run, a run still going or paused, a run that
 * broke before it finished) answers 200 `{ receipt: null, reason: "no-receipt" }`, so the browser
 * logs no failed request for it. A 404 means the server knows no run by this id; it also reads as
 * "no receipt", not an error. Any other failure throws.
 * A signature state the server did not name reads `unchecked`, never `valid`.
 */
export async function fetchRunReceipt(runId: string, fetchImpl: (url: string) => Promise<Response> = (u) => fetch(u)): Promise<RunReceiptResult> {
  if (!runId.trim()) return { receipt: null };
  const res = await fetchImpl(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/receipt`);
  if (res.status === 404) return { receipt: null };
  if (!res.ok) throw new Error(`Server returned ${res.status}`);
  const body = (await res.json()) as { readonly receipt?: unknown; readonly signature?: unknown; readonly reason?: unknown };
  if (typeof body.receipt !== "object" || body.receipt === null) return { receipt: null };
  const signature = SIGNATURES.find((s) => s === body.signature) ?? "unchecked";
  return { receipt: body.receipt as Record<string, unknown>, signature, redacted: body.reason === "redacted" };
}

/**
 * When to fetch again: the run's status changed, or another receipt event arrived (the receipt
 * is stored just after the run's last framework event, so a view that fetched on "completed"
 * alone can be a moment early).
 */
export function receiptReloadKey(status: string, events: readonly { readonly type: string }[]): string {
  return `${status}:${events.reduce((n, e) => (e.type === RUN_RECEIPT_EVENT ? n + 1 : n), 0)}`;
}

const NON_TERMINAL_RECEIPT_STATUSES = new Set([
  "",
  "live",
  "running",
  "pending",
  "queued",
  "starting",
  "active",
  "in_progress",
  "in-progress",
]);

/**
 * Whether the UI should fetch `GET /api/runs/:runId/receipt`.
 * Skips empty run ids and in-progress runs that have not yet recorded a
 * `RunReceiptRecorded` event so active runs never produce unnecessary requests or 404 noise.
 */
export function shouldFetchRunReceipt(runId: string, reloadKey?: string): boolean {
  if (!runId.trim()) return false;
  if (reloadKey === undefined) return true;
  const sep = reloadKey.lastIndexOf(":");
  const status = (sep === -1 ? reloadKey : reloadKey.slice(0, sep)).trim().toLowerCase();
  const count = sep === -1 ? 0 : Number(reloadKey.slice(sep + 1));
  if (Number.isFinite(count) && count > 0) return true;
  return !NON_TERMINAL_RECEIPT_STATUSES.has(status);
}
