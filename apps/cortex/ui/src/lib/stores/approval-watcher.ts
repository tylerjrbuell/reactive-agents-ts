/**
 * approval-watcher.ts — app-wide approval prompts (durable pauses and live waits).
 *
 * Fetches `/api/runs/pending-approvals` into `pendingApprovals` on mount, on
 * `cortex.resource.changed` (`resource: "approvals"`) WebSocket invalidation, and
 * on WebSocket reconnect (zero idle `setInterval` polling). Raises an interactive
 * toast (Approve / Deny) for a pending approval only while its run or chat is NOT
 * on screen (`showToast`, `lib/approval-surface.ts`): the open chat and the run
 * view show it inline instead. Pages report what is on screen with
 * {@link setApprovalView}; opening the approval's chat or run removes its toast.
 * Answering from any surface calls {@link clearApproval}, which drops it from the
 * shared store and removes its toast at once; a toast also clears when its
 * approval stops being pending.
 */
import { get, writable } from "svelte/store";
import { toast } from "./toast-store.js";
import { CORTEX_SERVER_URL } from "../constants.js";
import { redactSecrets } from "../run-error.js";
import type { PendingApprovalWire } from "../waiting-on-you.js";
import { APPROVAL_SUMMARY_KEY, OTHER_VIEW, approvalToastPlan, showToast, type ApprovalView } from "../approval-surface.js";

type Pending = PendingApprovalWire;

/** The approvals pending at the last poll (Beacon's "Needs you"), updated by the watcher. */
export const pendingApprovals = writable<readonly PendingApprovalWire[]>([]);

/** What is on screen, as far as approvals care (set by the chat page and the run view). */
export const approvalView = writable<ApprovalView>(OTHER_VIEW);

const keyFor = (p: Pick<Pending, "runId" | "gateId">) => `approval:${p.runId}|${p.gateId}`;

/** Toast keys currently shown by the watcher. */
const shown = new Set<string>();
/** Specific (runId|gateId) toast keys dismissed when switching away from a paused session. */
const dismissedKeys = new Set<string>();
/** Count and link of the summary toast now shown (empty when none). */
let summarySig = "";
/** Last active chat session id, so Svelte 5 cleanup-first transitions still recognize chat->chat navigation. */
let lastChatSessionId: string | undefined;

/**
 * Report that `view` is on screen. Returns the release: it resets the view only
 * if it is still this one, so a page unmounting after the next page mounted does
 * not wipe the new page's view. Use as `$effect(() => setApprovalView(view))`.
 *
 * When switching away from a paused chat session to a different view, any
 * currently pending approval toasts for that session are auto-dismissed so they
 * do not pop up stale after the user left the paused thread.
 */
export function setApprovalView(view: ApprovalView): () => void {
  const prev = get(approvalView);
  if (prev.kind === "chat" && (view.kind !== "chat" || view.sessionId !== prev.sessionId)) {
    markSessionToastsDismissed(prev.sessionId);
  }
  if (view.kind === "chat") {
    if (
      (prev.kind === "chat" && prev.sessionId !== view.sessionId) ||
      (lastChatSessionId !== undefined && lastChatSessionId !== view.sessionId)
    ) {
      dismissOtherSessionToasts(view.sessionId);
    }
    lastChatSessionId = view.sessionId;
  }
  approvalView.set(view);
  return () => {
    if (get(approvalView) === view) {
      if (view.kind === "chat") markSessionToastsDismissed(view.sessionId);
      approvalView.set(OTHER_VIEW);
    }
  };
}

function dismissOtherSessionToasts(activeSessionId: string): void {
  for (const a of get(pendingApprovals)) {
    if (a.chatSessionId !== undefined && a.chatSessionId !== activeSessionId) {
      const key = keyFor(a);
      dismissedKeys.add(key);
      if (shown.has(key)) {
        toast.removeByKey(key);
        shown.delete(key);
      }
    }
  }
}

function markSessionToastsDismissed(sessionId: string): void {
  for (const a of get(pendingApprovals)) {
    if (a.chatSessionId === sessionId) {
      const key = keyFor(a);
      dismissedKeys.add(key);
      if (shown.has(key)) {
        toast.removeByKey(key);
        shown.delete(key);
      }
    }
  }
}

/**
 * Auto-dismiss session-scoped "Approval needed" toasts for a paused chat session
 * (e.g. when switching away from or abandoning that session). Does not delete the
 * durable approval on the server; a new gateId for the session will still surface.
 */
export function dismissSessionApprovalToasts(sessionId: string): void {
  if (!sessionId) return;
  markSessionToastsDismissed(sessionId);
  reconcile(get(pendingApprovals), get(approvalView));
}

/**
 * Drop all pending approvals belonging to a deleted/abandoned chat session and
 * immediately dismiss any active toasts for them.
 */
export function clearSessionApprovals(sessionId: string): void {
  if (!sessionId) return;
  const current = get(pendingApprovals);
  const removed = current.filter((a) => a.chatSessionId === sessionId);
  for (const a of removed) {
    const key = keyFor(a);
    dismissedKeys.delete(key);
    if (shown.has(key)) {
      toast.removeByKey(key);
      shown.delete(key);
    }
  }
  if (removed.length > 0) {
    pendingApprovals.set(current.filter((a) => a.chatSessionId !== sessionId));
  }
}

/**
 * Optimistically insert or update a live pending approval (e.g. streamed over Chat
 * SSE for a sub-agent pause) so the `Agents` popover badge and `SubAgentSessionSheet`
 * reflect it immediately without waiting for a reload or WS round-trip.
 */
export function upsertPendingApproval(row: PendingApprovalWire): void {
  pendingApprovals.update((list) => {
    const idx = list.findIndex((a) => a.runId === row.runId && a.gateId === row.gateId);
    if (idx >= 0) {
      const next = [...list];
      next[idx] = { ...next[idx], ...row };
      return next;
    }
    return [...list, row];
  });
}

/**
 * An approval was answered (from a toast, a chat card or the run header): drop it
 * from the shared store and remove its toast now, without waiting for the next poll.
 */
export function clearApproval(runId: string, gateId?: string): void {
  // With a `gateId` only that request goes: parallel sub-agents share the run id and the
  // others are still waiting. Without one, every gate of the run (the run was answered whole).
  pendingApprovals.update((list) => list.filter((a) => a.runId !== runId || (gateId !== undefined && a.gateId !== gateId)));
  for (const key of [...shown]) {
    if (key === APPROVAL_SUMMARY_KEY) continue; // the next reconcile re-counts it
    if (gateId !== undefined ? key === `approval:${runId}|${gateId}` : key.startsWith(`approval:${runId}|`)) {
      toast.removeByKey(key);
      shown.delete(key);
    }
  }
}

function argPreview(args: unknown): string {
  try {
    const s = redactSecrets(typeof args === "string" ? args : JSON.stringify(args));
    return s.length > 80 ? `${s.slice(0, 80)}…` : s;
  } catch {
    return String(args);
  }
}

/**
 * The toast line for a pending approval: the call and where it came from.
 * Never the agent id (a chat agent's is a bare ULID, a desk run's a name plus
 * a timestamp); the Runs strip and the chat card name the run.
 */
export function approvalToastMessage(p: Pick<Pending, "toolName" | "args" | "chatSessionId" | "subAgent">): string {
  const who = p.subAgent ? `${p.subAgent} wants ` : "";
  return `${who}${p.toolName}(${argPreview(p.args)}) · ${p.chatSessionId ? "from a chat" : "from a desk run"}`;
}

/** Answer one pending approval by its gate: parallel sub-agents share the run id, so the gate says which. */
async function decide(p: Pick<Pending, "runId" | "gateId">, action: "approve" | "deny"): Promise<void> {
  try {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(p.runId)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(action === "deny" ? { reason: "Denied from Cortex" } : {}),
        ...(p.gateId ? { gateId: p.gateId } : {}),
      }),
    });
    if (res.ok) clearApproval(p.runId, p.gateId || undefined);
  } catch {
    /* network / server error — next poll re-surfaces if still pending */
  }
}

/**
 * Bring the toasts in line with what is pending and what is on screen: show one
 * for each pending approval that is not on screen, remove the rest.
 */
function reconcile(approvals: readonly Pending[], view: ApprovalView): void {
  // Prune dismissed keys that are no longer pending so the set stays bounded.
  const activeKeys = new Set(approvals.map(keyFor));
  for (const k of [...dismissedKeys]) {
    if (!activeKeys.has(k)) dismissedKeys.delete(k);
  }
  const wanted = new Map<string, Pending>();
  const plan = approvalToastPlan(approvals.filter((p) => !dismissedKeys.has(keyFor(p)) && showToast(p, view)));
  if (plan.kind === "each") for (const p of plan.approvals) wanted.set(keyFor(p), p);
  const summaryKey = plan.kind === "summary" ? APPROVAL_SUMMARY_KEY : undefined;
  for (const key of [...shown]) {
    if (!wanted.has(key) && key !== summaryKey) {
      toast.removeByKey(key);
      shown.delete(key);
      if (key === APPROVAL_SUMMARY_KEY) summarySig = "";
    }
  }
  if (plan.kind === "summary") {
    // Replaced (same key) only when the count or link changes, so a dismissed summary stays dismissed.
    const sig = `${plan.count}|${plan.href}`;
    if (sig === summarySig) return;
    summarySig = sig;
    shown.add(APPROVAL_SUMMARY_KEY);
    toast.add({
      kind: "warning",
      title: `${plan.count} approvals need you`,
      message: "Several runs are waiting. Open the first to answer it; the rest follow.",
      durationMs: 0,
      key: APPROVAL_SUMMARY_KEY,
      action: { label: "Review first", href: plan.href },
      buttons: undefined,
    });
  }
  for (const [key, p] of wanted) {
    if (shown.has(key)) continue;
    shown.add(key);
    toast.prompt({
      kind: "warning",
      title: "Approval needed",
      message: approvalToastMessage(p),
      key,
      buttons: [
        { label: "Approve", variant: "primary", onClick: () => decide(p, "approve") },
        { label: "Deny", variant: "danger", onClick: () => decide(p, "deny") },
      ],
    });
  }
}

let inFlight: Promise<void> | null = null;

/** Fetch `/api/runs/pending-approvals` once. Concurrent calls share one request. Never throws. */
export function refreshApprovals(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch(`${CORTEX_SERVER_URL}/api/runs/pending-approvals`);
      if (!res.ok) return;
      const approvals = ((await res.json()) as { approvals?: Pending[] }).approvals ?? [];
      pendingApprovals.set(approvals);
    } catch {
      /* server unreachable — reconnect resync will retry */
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Options for {@link startApprovalWatcher}. */
export interface ApprovalWatcherOptions {
  /** Optional push subscription (e.g. from a test or custom WS bridge) that triggers a refresh. */
  readonly subscribe?: (onPush: () => void) => () => void;
}

/**
 * Start watching pending approvals via initial fetch + `cortex.resource.changed`
 * WS push invalidation + reconnect resync (zero `setInterval` polling). Returns a stop fn.
 */
export function startApprovalWatcher(opts?: ApprovalWatcherOptions): () => void {
  // Re-decide the toasts whenever the pending list or the view changes (opening the chat removes its toast).
  let latest: readonly Pending[] = [];
  let view: ApprovalView = get(approvalView);
  const offPending = pendingApprovals.subscribe((list) => {
    latest = list;
    reconcile(latest, view);
  });
  const offView = approvalView.subscribe((v) => {
    view = v;
    reconcile(latest, view);
  });

  const onResourceChanged = (e: Event): void => {
    const detail = (e as CustomEvent<{ resource?: string }>).detail;
    if (detail?.resource === "approvals") void refreshApprovals();
  };
  const onReconnected = (): void => {
    void refreshApprovals();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("cortex:resource-changed", onResourceChanged);
    window.addEventListener("cortex:ws-reconnected", onReconnected);
  }
  const offCustom = opts?.subscribe?.(() => void refreshApprovals());

  void refreshApprovals();
  return () => {
    offCustom?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("cortex:resource-changed", onResourceChanged);
      window.removeEventListener("cortex:ws-reconnected", onReconnected);
    }
    offPending();
    offView();
    lastChatSessionId = undefined;
  };
}
