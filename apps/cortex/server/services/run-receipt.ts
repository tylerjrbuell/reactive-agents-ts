/**
 * Keeps the receipt of a run Cortex started. The framework attaches a `TrustReceipt` (graded
 * evidence about how the answer was produced) to a run's terminal result and to
 * `StreamCompleted`, and publishes it on no bus event, so without this the receipt is gone once
 * the result is. Cortex writes it as its own run event, `RunReceiptRecorded`, through the same
 * ingest path every other run event takes: it lands in `cortex_events` with no schema change and
 * `GET /api/runs/:runId/receipt` reads it back.
 *
 * Rules:
 * - Only a terminal result has a receipt. A run paused on an approval gate or a question stores
 *   none; neither does a run that broke before it returned a result.
 * - The receipt is stored as the run produced it, signature included. Cortex never signs one.
 * - A run that ends more than once under one run id (paused, then resumed) keeps each receipt;
 *   the last one is the run's receipt.
 */
import { Effect } from "effect";
import type { openDatabase } from "../db/schema.js";
import { emitErrorSwallowed, errorTag, type AgentEvent, type TrustReceipt } from "@reactive-agents/core";
import { verifyReceipt } from "@reactive-agents/runtime";
import type { CortexIngestMessage } from "../types.js";
import { scrubSecrets } from "./secret-scrub.js";
import { cortexSynthesizedEvent, type RunEventSink } from "./structured-output-event.js";

/** The tag of the run event that carries a run's receipt (Cortex's own, not a framework event). */
export const RUN_RECEIPT_EVENT = "RunReceiptRecorded";

/** What checking a stored receipt's signature found. */
export type RunReceiptSignature = "valid" | "invalid" | "unsigned";

/** A value that has the receipt's one always-present field. */
const isReceipt = (v: unknown): v is TrustReceipt =>
  typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { verdict?: unknown }).verdict === "string";

/**
 * The receipt of a run result (`AgentResult`) or a terminal stream event (`StreamCompleted`), or
 * `undefined` when there is none to keep: the run is paused (`status` `awaiting-approval` /
 * `awaiting-interaction`), or the value carries no receipt.
 */
export function receiptOfResult(result: unknown): TrustReceipt | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const r = result as { readonly status?: unknown; readonly receipt?: unknown };
  if (r.status === "awaiting-approval" || r.status === "awaiting-interaction") return undefined;
  return isReceipt(r.receipt) ? r.receipt : undefined;
}

/**
 * The `RunReceiptRecorded` event for `receipt`.
 *
 * Ingest replaces every revealed global secret in an event before it is stored (`secret-scrub.ts`),
 * the receipt included: a secret must never reach the event log, signed receipt or not. A receipt
 * that carries one (a tool name or deliverable spec that echoes it, say) is therefore stored
 * changed, and a signed one can no longer match its signature. The event is marked
 * `redacted: true` in that case, so a reader can tell "Cortex removed a secret from this copy"
 * from "someone changed this receipt".
 */
export function runReceiptEvent(runId: string, agentId: string, receipt: TrustReceipt): AgentEvent {
  const redacted = JSON.stringify(scrubSecrets(receipt)) !== JSON.stringify(receipt);
  return cortexSynthesizedEvent(RUN_RECEIPT_EVENT, runId, agentId, { receipt, ...(redacted ? { redacted: true } : {}) });
}

/**
 * Store the receipt of a finished run. Call it with every result a run path gets back; a result
 * with no receipt to keep (see {@link receiptOfResult}) stores nothing. Fire-and-forget: a store
 * failure is reported as a swallowed error and never fails the run. Returns whether a receipt
 * was sent to the sink.
 */
export function storeRunReceipt(
  sink: RunEventSink | undefined,
  run: { readonly agentId: string; readonly runId: string; readonly sessionId?: string },
  result: unknown,
): boolean {
  const receipt = receiptOfResult(result);
  if (sink === undefined || receipt === undefined) return false;
  const msg: CortexIngestMessage = {
    v: 1,
    agentId: run.agentId,
    runId: run.runId,
    ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
    event: runReceiptEvent(run.runId, run.agentId, receipt),
  };
  Effect.runFork(
    sink
      .handleEvent(run.agentId, run.runId, msg)
      .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/run-receipt.ts:store", tag: errorTag(err) }))),
  );
  return true;
}

/**
 * What makes two receipt copies the same receipt: the fields the framework stamps once when it
 * computes it (time, model, config hash, verdict, confidence) and the signature when there is one.
 * The whole JSON is no key: the bus copy of a receipt is pattern-redacted and the result copy is not,
 * so a secret-looking string makes their texts differ although they are one receipt. A resumed run's
 * second receipt has its own `computedAt` (and verdict, confidence or signature), so it stays distinct.
 */
function receiptIdentity(receipt: TrustReceipt): string {
  return JSON.stringify([receipt.computedAt, receipt.modelId, receipt.configHash ?? null, receipt.verdict, receipt.confidence, receipt.signature?.sig ?? null]);
}

/**
 * Ingest's one home for receipt idempotency. A receipt reaches ingest by two routes: the framework
 * publishes `RunReceiptRecorded` on the bus (forwarded for any run, Cortex-started or not), and
 * `storeRunReceipt` writes the same tag from the run result. For a run Cortex started both arrive.
 * Returns the event to store, or `undefined` when this run already holds that exact receipt.
 * A receipt that differs (a run resumed after a gate ends twice) is kept. When secret scrubbing
 * changed the receipt (`scrubbed`), the event is marked `redacted: true`, whichever route it took.
 */
export function receiptEventToStore(
  db: ReturnType<typeof openDatabase>,
  runId: string,
  event: AgentEvent,
  scrubbed: boolean,
): AgentEvent | undefined {
  const receipt = (event as { readonly receipt?: unknown }).receipt;
  if (!isReceipt(receipt)) return event;
  const key = receiptIdentity(receipt);
  const rows = db
    .prepare("SELECT payload FROM cortex_events WHERE run_id = ? AND type = ?")
    .all(runId, RUN_RECEIPT_EVENT) as { payload: string }[];
  for (const row of rows) {
    try {
      const stored = JSON.parse(row.payload) as { readonly receipt?: unknown };
      if (isReceipt(stored.receipt) && receiptIdentity(stored.receipt) === key) return undefined;
    } catch {
      // An unreadable row never matches.
    }
  }
  const alreadyRedacted = (event as { readonly redacted?: unknown }).redacted === true;
  return scrubbed && !alreadyRedacted ? ({ ...event, redacted: true } as AgentEvent) : event;
}

/**
 * The receipt stored for a run, from its event rows (`store.getRunEvents`): the last
 * `RunReceiptRecorded`. `undefined` when the run has none, or the stored row cannot be read.
 * `redacted` is true when Cortex replaced a secret value in the copy it stored (see
 * {@link runReceiptEvent}).
 */
export function storedReceiptOf(
  events: readonly { readonly type: string; readonly payload: string }[],
): { readonly receipt: TrustReceipt; readonly redacted: boolean } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i];
    if (row === undefined || row.type !== RUN_RECEIPT_EVENT) continue;
    try {
      const stored = JSON.parse(row.payload) as { readonly receipt?: unknown; readonly redacted?: unknown };
      if (isReceipt(stored.receipt)) return { receipt: stored.receipt, redacted: stored.redacted === true };
    } catch {
      // An unreadable row is no receipt; an older readable one still counts.
    }
  }
  return undefined;
}

/**
 * Whether a stored receipt still matches its signature: `unsigned` when it has none, else the
 * runtime's `verifyReceipt` (the receipt's own bytes against its own embedded public key). `valid`
 * means "not changed since it was signed", never that the answer is correct.
 */
export async function signatureStateOf(receipt: TrustReceipt): Promise<RunReceiptSignature> {
  if (receipt.signature === undefined || receipt.signature === null) return "unsigned";
  return (await verifyReceipt(receipt)) ? "valid" : "invalid";
}
