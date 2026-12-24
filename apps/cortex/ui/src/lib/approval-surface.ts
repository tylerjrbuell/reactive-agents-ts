/**
 * One approval surface at a time. A pending approval shows inline where its run
 * or chat is on screen (the chat's approval card, the run view header); the
 * app-wide "Approval needed" toast is only for approvals whose run or chat is NOT
 * on screen (another route, another chat session, the run view of another run).
 * Pure.
 */
import { waitingRunsOf, type PendingApprovalWire } from "./waiting-on-you.js";

/** What the user is looking at, as far as approvals care. */
export type ApprovalView =
  | { readonly kind: "chat"; readonly sessionId: string }
  | { readonly kind: "run"; readonly runId: string; readonly agentId: string; readonly chatSessionId?: string }
  | { readonly kind: "other" };

/** Nothing that shows approvals inline is on screen. */
export const OTHER_VIEW: ApprovalView = { kind: "other" };

/**
 * True when `approval` already has an inline surface in `view`: the open chat is
 * the approval's chat session, or the run view would show it in its header (the
 * same match the run view uses, `waitingRunsOf`: the run id, else a chat
 * approval's session, else a desk approval's agent).
 */
export function approvalOnScreen(approval: PendingApprovalWire, view: ApprovalView): boolean {
  if (view.kind === "chat") return approval.chatSessionId !== undefined && approval.chatSessionId === view.sessionId;
  if (view.kind === "run") {
    const run = {
      runId: view.runId,
      agentId: view.agentId,
      startedAt: 0,
      ...(view.chatSessionId !== undefined ? { chatSessionId: view.chatSessionId } : {}),
    };
    return waitingRunsOf([run], [approval], []).has(view.runId);
  }
  return false;
}

/** True when the app-wide toast should show `approval` in `view` (it is not on screen). */
export function showToast(approval: PendingApprovalWire, view: ApprovalView): boolean {
  return !approvalOnScreen(approval, view);
}

/** Toast key of the single "N approvals" toast that replaces the per-approval toasts. */
export const APPROVAL_SUMMARY_KEY = "approval:summary";

/** What the app-wide approval toasts look like for the approvals that are off screen. */
export type ApprovalToastPlan =
  | { readonly kind: "each"; readonly approvals: readonly PendingApprovalWire[] }
  | {
      readonly kind: "summary";
      readonly count: number;
      /** Where to answer the first one (its chat or run); the rest follow once it is answered. */
      readonly href: string;
    };

/** Where a pending approval is answered inline: its chat, else its run view. */
export function approvalHref(a: Pick<PendingApprovalWire, "runId" | "chatSessionId">): string {
  return a.chatSessionId !== undefined
    ? `/chat?session=${encodeURIComponent(a.chatSessionId)}`
    : `/run/${encodeURIComponent(a.runId)}`;
}

/**
 * One toast per off-screen approval while there is one; two or more collapse into a single
 * "N approvals" toast (a stack of Approve/Deny toasts covered the composer and the Inspector).
 * Collapsing never approves anything: the summary only links to the first approval.
 */
export function approvalToastPlan(offScreen: readonly PendingApprovalWire[]): ApprovalToastPlan {
  const first = offScreen[0];
  if (offScreen.length <= 1 || first === undefined) return { kind: "each", approvals: offScreen };
  return { kind: "summary", count: offScreen.length, href: approvalHref(first) };
}
