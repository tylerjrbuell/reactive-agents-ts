/**
 * `GET /api/runs/:runId/receipt`: the receipt Cortex kept for a run (`services/run-receipt.ts`).
 *
 *  - 200 `{ receipt, signature }`: the stored receipt, and what checking its signature found
 *    (`valid`, `invalid` or `unsigned`). The check runs on every read, so a receipt changed in
 *    the database after the run reads `invalid`.
 *  - 200 `{ receipt, signature, reason: "redacted" }`: Cortex replaced a secret value in the copy
 *    it stored (ingest scrubs every event). A signed receipt then reads `invalid` because of that
 *    replacement, not because someone changed it; the stored copy cannot show which, so the
 *    signature state stays `invalid` and `reason` says why.
 *  - 200 `{ receipt: null, reason: "no-receipt" }`: the run exists and has no receipt (still going,
 *    paused, broke before it finished, or recorded before receipts were kept). That is an answer,
 *    not an error, so a view that reads every run's receipt logs no failed request in the browser.
 *  - 404 `{ error, code: "run-not-found" }`: no run has this id.
 */
import { Elysia } from "elysia";
import { Effect, Layer, Option } from "effect";
import { CortexStoreService } from "../services/store-service.js";
import { RUN_RECEIPT_EVENT, signatureStateOf, storedReceiptOf } from "../services/run-receipt.js";
import { buildRunAssessment } from "../services/run-assessment.js";
import { readRunTraceFile, traceDirs } from "../services/run-trace-file.js";

/** Extract a stored `RunReceiptRecorded` event from a JSONL trace file if one was written there. */
function receiptFromTraceJsonl(raw: string): ReturnType<typeof storedReceiptOf> {
  const rows: { type: string; payload: string }[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as { _tag?: unknown; kind?: unknown; receipt?: unknown };
      if ((parsed._tag === RUN_RECEIPT_EVENT || parsed.kind === RUN_RECEIPT_EVENT) && parsed.receipt !== undefined) {
        rows.push({ type: RUN_RECEIPT_EVENT, payload: line });
      }
    } catch {
      /* skip corrupt line */
    }
  }
  return rows.length > 0 ? storedReceiptOf(rows) : undefined;
}

export const runReceiptRouter = (
  storeLayer: Layer.Layer<CortexStoreService>,
  traceDirsProvider: () => readonly string[] = () => traceDirs(),
) =>
  new Elysia().get("/:runId/receipt", async ({ params, set }) => {
    const found = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* CortexStoreService;
        const stored = storedReceiptOf(yield* store.getRunEvents(params.runId));
        if (stored !== undefined) return stored;
        if (Option.isSome(yield* store.getRun(params.runId))) return { missing: "no-receipt" as const };
        const traceRaw = readRunTraceFile(params.runId, traceDirsProvider());
        if (traceRaw !== undefined) {
          const fromTrace = receiptFromTraceJsonl(traceRaw);
          return fromTrace !== undefined ? fromTrace : { missing: "no-receipt" as const };
        }
        return { missing: "run-not-found" as const };
      }).pipe(Effect.provide(storeLayer)),
    );
    if ("missing" in found) {
      if (found.missing === "no-receipt") return { receipt: null, reason: found.missing };
      set.status = 404;
      return { error: "Run not found", code: found.missing };
    }
    const signature = await signatureStateOf(found.receipt);
    return { receipt: found.receipt, signature, ...(found.redacted ? { reason: "redacted" as const } : {}) };
  })
  .get("/:runId/assessment", async ({ params, set }) => {
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* CortexStoreService;
        const runOpt = yield* store.getRun(params.runId);
        if (Option.isNone(runOpt)) return null;
        const events = yield* store.getRunEvents(params.runId);
        const stored = storedReceiptOf(events);
        return buildRunAssessment({
          runId: params.runId,
          runRow: runOpt.value,
          events,
          storedReceipt: stored?.receipt,
        });
      }).pipe(Effect.provide(storeLayer)),
    );
    if (res === null) {
      set.status = 404;
      return { error: "Run not found", code: "run-not-found" };
    }
    return res;
  });
