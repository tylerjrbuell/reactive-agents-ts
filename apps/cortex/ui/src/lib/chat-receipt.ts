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
 * A live turn becomes a stored turn a moment after its stream ends: the chat store swaps it for
 * the server's row, which has another turn id, the same run id and no live receipt. The section
 * follows the run, not the turn id (`chatReceiptRunId`), and keeps the live receipt it showed
 * (`holdLiveReceipt`) until the stored copy answers, so a card once shown is never replaced by
 * "loading".
 *
 * A turn stores one run id. When the turn took more than one run (a run continued as a new run),
 * that id is the last run's, so the receipt is the last run's and `note` says so.
 */
import type { ReceiptSignatureState } from "@reactive-agents/ui-core";
import type { RunReceiptResult } from "$lib/run-receipt.js";

/** The slice of a chat turn the section reads. */
export interface ReceiptTurn {
  readonly streaming?: boolean;
  /** The stored turn's run id (the server's row has it). */
  readonly runId?: string;
  /** The run id the live turn's `StreamCompleted` named, before the stored row replaces the turn. */
  readonly liveRunId?: string;
  readonly continuedFrom?: string;
  /** The receipt on the live turn's `StreamCompleted`, when it carried one. */
  readonly receipt?: Record<string, unknown>;
  /** Tool calls recorded on the turn (including meta-tools such as `activate-skill`). */
  readonly toolCalls?: ReadonlyArray<{ readonly name?: string; readonly status?: string; readonly error?: string }>;
  /** Flat list of tool names used on the turn, when present. */
  readonly toolsUsed?: readonly string[];
}

/** A live receipt the section already showed, and the run it belongs to. */
export interface HeldReceipt {
  readonly runId: string;
  readonly receipt: Record<string, unknown>;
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
 * Distinct tool names invoked on `turn` (from `toolCalls` and `toolsUsed`, preserving first-seen order).
 */
export function invokedToolsOfTurn(turn: ReceiptTurn | undefined): readonly string[] {
  if (!turn) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined): void => {
    const name = raw?.trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  if (turn.toolCalls) {
    for (const tc of turn.toolCalls) add(tc.name);
  }
  if (turn.toolsUsed) {
    for (const name of turn.toolsUsed) add(name);
  }
  return out;
}

/**
 * The run whose receipt the section reads: the stored turn's run id, else the one the live turn's
 * stream named. Empty while the turn streams or when it has no run. It is the same for a live turn
 * and for the stored row that replaces it.
 */
export function chatReceiptRunId(turn: ReceiptTurn | undefined): string {
  return turn && !turn.streaming ? (turn.runId ?? turn.liveRunId ?? "") : "";
}

/**
 * Changes when the stored copy should be read: the run ended (the live turn names its run), and
 * once more when the stored row replaced the live turn, because the first read can be a moment
 * ahead of the server writing the receipt. Empty when there is nothing to read.
 */
export function chatReceiptKey(turn: ReceiptTurn | undefined): string {
  const runId = chatReceiptRunId(turn);
  return runId === "" ? "" : `${runId}:${turn?.runId ? "stored" : "live"}`;
}

/**
 * Remember the live receipt of the turn on screen, by run. Returns `held` unchanged for a turn
 * that carries none (the stored row that replaced the live turn), so the section can keep showing
 * it for the same run.
 */
export function holdLiveReceipt(held: HeldReceipt | undefined, turn: ReceiptTurn | undefined): HeldReceipt | undefined {
  const runId = chatReceiptRunId(turn);
  if (runId === "" || !turn?.receipt) return held;
  return held?.runId === runId && held.receipt === turn.receipt ? held : { runId, receipt: turn.receipt };
}

/**
 * The section's state for `turn`. `fetched` is the route's answer for the turn's run
 * (`undefined` while it is not known yet; `fetchFailed` when the request broke). `held` is the
 * live receipt the section showed before (`holdLiveReceipt`): it stands in for the turn's own
 * when the turn is the same run's stored row.
 */
export function chatReceiptState(
  turn: ReceiptTurn | undefined,
  fetched: RunReceiptResult | undefined,
  fetchFailed = false,
  held?: HeldReceipt,
): ChatReceiptState {
  if (!turn) return { kind: "none", reason: NO_RECEIPT_REASON.noTurn };
  if (turn.streaming) return { kind: "none", reason: NO_RECEIPT_REASON.streaming };
  if (fetched && fetched.receipt !== null) {
    return { kind: "receipt", receipt: fetched.receipt, signature: fetched.signature, redacted: fetched.redacted, source: "stored", ...noteOf(turn) };
  }
  // No stored copy (yet, or at all): the live receipt, unchecked. The turn's own, else the one
  // this section showed for the same run before the stored row replaced the live turn.
  const runId = chatReceiptRunId(turn);
  const live = turn.receipt ?? (held !== undefined && held.runId === runId ?held.receipt : undefined);
  if (live) return { kind: "receipt", receipt: live, redacted: false, source: "live", ...noteOf(turn) };
  if (runId === "") return { kind: "none", reason: NO_RECEIPT_REASON.noRun };
  if (fetched === undefined && !fetchFailed) return { kind: "loading" };
  return { kind: "none", reason: NO_RECEIPT_REASON.notStored };
}
