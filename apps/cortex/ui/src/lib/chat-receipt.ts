/**
 * What the chat inspector's Receipt section shows for one assistant turn. Pure: the section
 * (`components/chat/ChatTurnReceipt.svelte`) fetches and renders; the rules are here.
 *
 * Sources, in order:
 *  1. The server's stored copy (`GET /api/runs/:runId/receipt` by the turn's run id), once it
 *     answered. Only this source gives a signature state: the server checked it.
 *  2. The receipt the turn's `StreamCompleted` carried, kept on the live turn. Nobody checked its
 *     signature here, so a signed one reads "Signed, not checked", never valid.
 *  3. Nothing: an empty state that says why.
 *
 * A turn stores one run id. When the turn took more than one run (a run continued as a new run),
 * that id is the last run's, so the receipt is the last run's and `note` says so.
 */
import type { ReceiptSignatureState } from "@reactive-agents/ui-core";
import type { RunReceiptResult } from "$lib/run-receipt.js";

/** The slice of a chat turn the section reads. */
export interface ReceiptTurn {
  readonly streaming?: boolean;
  readonly runId?: string;
  readonly continuedFrom?: string;
  /** The receipt on the live turn's `StreamCompleted`, when it carried one. */
  readonly receipt?: Record<string, unknown>;
}

/** What to draw. */
export type ChatReceiptState =
  /** The run is still going and there is nothing to show yet. */
  | { readonly kind: "none"; readonly reason: string }
  /** The stored copy is being read and the turn has no live receipt to show meanwhile. */
  | { readonly kind: "loading" }
  | {
      readonly kind: "receipt";
      readonly receipt: Record<string, unknown>;
      /** The server's check; absent when this is the live copy (the card then never says valid). */
      readonly signature?: ReceiptSignatureState;
      readonly redacted: boolean;
      /** `stored` = the server's copy, `live` = the copy from the turn's stream. */
      readonly source: "stored" | "live";
      /** One short line about which run this is, when the turn took more than one. */
      readonly note?: string;
    };

/** Why a turn has no receipt, by what is known about it. */
export const NO_RECEIPT_REASON = {
  noTurn: "Send a message to get a receipt for its run.",
  streaming: "The receipt is written when the run finishes.",
  noRun: "This turn started no run with a receipt: it was answered directly, or it predates run ids.",
  notStored:
    "No receipt was stored for this turn's run: the run was paused or stopped before it finished, broke before it returned a result, or was recorded before receipts were kept.",
} as const;

const noteOf = (turn: ReceiptTurn): { readonly note?: string } =>
  turn.continuedFrom ? { note: "This turn continued an earlier run as a new run. The receipt is for the last run of the turn." } : {};

/**
 * The section's state for `turn`. `fetched` is the route's answer for the turn's run id
 * (`undefined` while it is not known yet; `fetchFailed` when the request broke).
 */
export function chatReceiptState(turn: ReceiptTurn | undefined, fetched: RunReceiptResult | undefined, fetchFailed = false): ChatReceiptState {
  if (!turn) return { kind: "none", reason: NO_RECEIPT_REASON.noTurn };
  if (turn.streaming) return { kind: "none", reason: NO_RECEIPT_REASON.streaming };
  if (fetched && fetched.receipt !== null) {
    return { kind: "receipt", receipt: fetched.receipt, signature: fetched.signature, redacted: fetched.redacted, source: "stored", ...noteOf(turn) };
  }
  // No stored copy (yet, or at all): the live turn's own receipt, unchecked.
  if (turn.receipt) return { kind: "receipt", receipt: turn.receipt, redacted: false, source: "live", ...noteOf(turn) };
  if (!turn.runId) return { kind: "none", reason: NO_RECEIPT_REASON.noRun };
  if (fetched === undefined && !fetchFailed) return { kind: "loading" };
  return { kind: "none", reason: NO_RECEIPT_REASON.notStored };
}

/** Changes when the stored copy should be read again: another turn, another run, or the run just ended. */
export function chatReceiptKey(turn: ReceiptTurn & { readonly id?: number } | undefined): string {
  return turn?.runId && !turn.streaming ? `${turn.id ?? ""}:${turn.runId}` : "";
}
