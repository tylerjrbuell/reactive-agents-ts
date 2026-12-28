/**
 * A chat turn waiting LIVE on an approval (no durable runs): the run stays open
 * and its stream sends `ApprovalRequested` (runtime HumanGate). The turn shows an
 * Approve / Deny card until the run moves on. Pure.
 *
 * Approve / Deny go to `POST /api/runs/:runId/approve|deny`, the shared registry
 * that also answers durable pauses (server `durable-approvals.ts`), so the card,
 * the app-wide toast and the run view stay one decision.
 */
import { writable } from "svelte/store";
import {
  approvalCardKey,
  hideCardKey,
  type ApprovalRequest,
  type TrustGrantApprovalPayloadWire,
  type UiStreamEvent,
} from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "./constants.js";
import type { PendingApprovalWire } from "./waiting-on-you.js";
import type { BatchItemDecisionsWire } from "./chat-approvals.js";

/** The approval a streaming chat turn is waiting on. */
export type LiveApproval = ApprovalRequest;

/** Events that mean the run moved past its wait (answered, refused, or ended). */
const MOVED_ON: ReadonlySet<UiStreamEvent["_tag"]> = new Set([
  "ToolCallStarted",
  "ToolCallCompleted",
  "IterationProgress",
  "TextDelta",
  "StreamCompleted",
  "StreamError",
  "StreamCancelled",
]);

/**
 * The turn's live approval after `event`: set by `ApprovalRequested`, cleared
 * once the run moves on, unchanged otherwise (the same reference, so callers
 * can skip a patch).
 */
export function liveApprovalAfter(current: LiveApproval | undefined, event: UiStreamEvent): LiveApproval | undefined {
  if (event._tag === "ApprovalRequested") {
    return {
      runId: event.runId,
      gateId: event.gateId,
      toolName: event.toolName,
      args: event.args,
      ...(event.subAgent !== undefined ? { subAgent: event.subAgent } : {}),
      ...(event.pauseReasonKind !== undefined ? { pauseReasonKind: event.pauseReasonKind } : {}),
      ...(event.effect !== undefined ? { effect: event.effect } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
      ...(event.batch !== undefined ? { batch: event.batch } : {}),
      ...(event.expiredGrantId !== undefined ? { expiredGrantId: event.expiredGrantId } : {}),
      ...(event.callsUsed !== undefined ? { callsUsed: event.callsUsed } : {}),
      ...(event.maxCalls !== undefined ? { maxCalls: event.maxCalls } : {}),
      ...(event.judgeRationale !== undefined ? { judgeRationale: event.judgeRationale } : {}),
      ...(event.suggestedGrants !== undefined ? { suggestedGrants: event.suggestedGrants } : {}),
    };
  }
  return current !== undefined && MOVED_ON.has(event._tag) ? undefined : current;
}

/**
 * Approval cards the user dismissed in this browser session. Dismiss hides the
 * card only (`ApprovalCard`'s `onHide`): the approval stays pending and reachable (run view
 * header, Runs "Waiting on you"). Keys are ui-core `approvalCardKey`.
 */
export const hiddenApprovalCards = writable<ReadonlySet<string>>(new Set());

/** Hide one approval card (Dismiss). */
export function hideApprovalCard(a: { readonly runId: string; readonly gateId: string }): void {
  hiddenApprovalCards.update((s) => hideCardKey(s, approvalCardKey(a)));
}

/**
 * The live approvals of an open chat that no streaming turn shows: a wait the
 * app-wide list knows for `sessionId` (e.g. after a reload, when the turn's stream
 * is gone) that is neither a held durable pause (`durableRunIds`, its own card; a
 * sub-agent's request is never that pause, also when the resumed run keeps its id)
 * nor a streaming turn's `liveApproval` (`streamingCards`, by {@link approvalCardKey}:
 * parallel sub-agents hold several gates under one run id, so a run id alone would
 * hide the ones the turn does not show), and not hidden.
 */
export function orphanChatApprovals(
  sessionId: string,
  pending: readonly PendingApprovalWire[],
  durableRunIds: ReadonlySet<string>,
  streamingCards: ReadonlySet<string>,
  hidden: ReadonlySet<string>,
): LiveApproval[] {
  return pending
    .filter(
      (p) =>
        p.chatSessionId === sessionId &&
        (p.subAgent !== undefined || !durableRunIds.has(p.runId)) &&
        !streamingCards.has(approvalCardKey(p)) &&
        !hidden.has(approvalCardKey(p)),
    )
    .map((p) => ({
      runId: p.runId,
      gateId: p.gateId,
      toolName: p.toolName,
      args: p.args,
      ...(p.subAgent !== undefined ? { subAgent: p.subAgent } : {}),
      ...(p.pauseReasonKind !== undefined ? { pauseReasonKind: p.pauseReasonKind } : {}),
      ...(p.effect !== undefined ? { effect: p.effect } : {}),
      ...(p.reason !== undefined ? { reason: p.reason } : {}),
      ...(p.batch !== undefined ? { batch: p.batch } : {}),
      ...(p.expiredGrantId !== undefined ? { expiredGrantId: p.expiredGrantId } : {}),
      ...(p.callsUsed !== undefined ? { callsUsed: p.callsUsed } : {}),
      ...(p.maxCalls !== undefined ? { maxCalls: p.maxCalls } : {}),
      ...(p.judgeRationale !== undefined ? { judgeRationale: p.judgeRationale } : {}),
      ...(p.suggestedGrants !== undefined ? { suggestedGrants: p.suggestedGrants } : {}),
    }));
}

/**
 * Approve or deny a live wait. `gateId` answers exactly that request (parallel
 * sub-agents share the run id); without it the server answers the oldest wait.
 * `stop` (deny only) also ends the run: Deny and stop, and what Dismiss does for a live wait.
 * `ok: false` carries the reason it was not delivered.
 */
export async function decideLiveApproval(
  runId: string,
  verb: "approve" | "deny",
  reason?: string,
  fetchFn: typeof fetch = fetch,
  gateId?: string,
  stop?: boolean,
  opts?: {
    readonly grant?: TrustGrantApprovalPayloadWire;
    readonly grants?: readonly TrustGrantApprovalPayloadWire[];
    readonly batchItemDecisions?: BatchItemDecisionsWire;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/${verb}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(verb === "deny" ? { reason: reason?.trim() ? reason.trim() : "Denied in Cortex chat." } : {}),
        ...(gateId !== undefined ? { gateId } : {}),
        ...(verb === "deny" && stop === true ? { stop: true } : {}),
        ...(verb === "approve" && opts?.grant ? { grant: opts.grant } : {}),
        ...(verb === "approve" && opts?.grants && opts.grants.length > 0 ? { grants: opts.grants } : {}),
        ...(verb === "approve" && opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
      }),
    });
    if (!res.ok) return { ok: false, error: `Server returned ${res.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
