import type {
  ApprovalGrantOption,
  PauseReasonKindWire,
  PendingApprovalBatchWire,
  TrustGrantApprovalPayloadWire,
} from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import type { PersistedTrace } from "$lib/stores/chat-hydrate.js";

/** Per-item decision override map for a batched approval pause. */
export type BatchItemDecisionsWire = Readonly<
  Record<string, { readonly approve: boolean; readonly reason?: string }>
>;

/** Optional grant(s) + batch overrides attached to an approval decision. */
export interface ApprovalActionOpts {
  readonly grant?: TrustGrantApprovalPayloadWire;
  readonly grants?: readonly TrustGrantApprovalPayloadWire[];
  readonly batchItemDecisions?: BatchItemDecisionsWire;
}

/**
 * A chat turn paused on a durable approval gate (server `chat-approvals.ts`). Its user
 * message is not in the thread's turns until Approve / Deny lands the reply. The card shown for
 * it is `ApprovalCard` from `@reactive-agents/svelte/components`; the parameter rules (rows,
 * full text, masking hook) are `approvalArgRows` and friends in `@reactive-agents/ui-core`.
 */
export interface ChatPendingApprovalWire {
  readonly runId: string;
  readonly sessionId: string;
  readonly userMessage: string;
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly createdAt: number;
  readonly pauseReasonKind?: PauseReasonKindWire;
  readonly effect?: string;
  readonly reason?: string;
  readonly batch?: PendingApprovalBatchWire;
  readonly expiredGrantId?: string;
  readonly callsUsed?: number;
  readonly maxCalls?: number;
  readonly judgeRationale?: string;
  /** Server-computed TrustGrant suggestions for split-button rendering. */
  readonly suggestedGrants?: readonly ApprovalGrantOption[];
  /** Folded pre-pause trace projected from server `leg_events_json` (tool calls, thinking, checklist, strategy). */
  readonly pausedTurnTrace?: PersistedTrace;
  /** Bounded pre-pause narration streamed before the approval pause. */
  readonly pausedNarration?: string;
}

/** What the user can do with a paused turn. */
export type ApprovalVerb = "approve" | "deny" | "dismiss";

/** Server answer to a decision: the run finished, paused again on another gate, or failed. */
export type ApprovalDecisionResult =
  | { readonly ok: true; readonly status: "completed" | "awaiting-approval" | "dismissed" }
  | { readonly ok: false; readonly status: number; readonly error: string };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Server answer to starting a decision as a live turn. */
export type ApprovalStartResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly error: string };

/**
 * Approve or deny a paused chat turn as a live turn: the server records the decision and answers
 * at once while the run goes on, so the page attaches to it (`chatStore.resumeActiveTurn`) and the
 * gated call and its result appear in the thread as they happen. Never throws.
 */
export async function startChatApproval(
  sessionId: string,
  runId: string,
  verb: Exclude<ApprovalVerb, "dismiss">,
  reason?: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  opts?: ApprovalActionOpts,
): Promise<ApprovalStartResult> {
  const url = `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(runId)}/${verb}/start`;
  try {
    const payload = {
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
      ...(verb === "approve" && opts?.grant ? { grant: opts.grant } : {}),
      ...(verb === "approve" && opts?.grants && opts.grants.length > 0 ? { grants: opts.grants } : {}),
      ...(verb === "approve" && opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
    };
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) return { ok: false, status: res.status, error: body.error ?? `Request failed (${res.status})` };
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Deny a paused chat turn and end it: the server drops the pending gate, ends the run and lands a stop
 * line in the thread, with no further model call (so the agent cannot ask again). Never throws.
 */
export async function denyAndStopChatApproval(
  sessionId: string,
  runId: string,
  reason?: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
): Promise<ApprovalStartResult> {
  const url = `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(runId)}/deny-stop`;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reason?.trim() ? { reason: reason.trim() } : {}),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) return { ok: false, status: res.status, error: body.error ?? `Request failed (${res.status})` };
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

/** POST a decision for a paused chat turn. Never throws; network errors come back as `ok: false`. */
export async function decideChatApproval(
  sessionId: string,
  runId: string,
  verb: ApprovalVerb,
  reason?: string,
  fetchFn: Fetch = (url, init) => fetch(url, init),
  opts?: ApprovalActionOpts,
): Promise<ApprovalDecisionResult> {
  const url = `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(runId)}/${verb}`;
  try {
    const payload = {
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
      ...(verb === "approve" && opts?.grant ? { grant: opts.grant } : {}),
      ...(verb === "approve" && opts?.grants && opts.grants.length > 0 ? { grants: opts.grants } : {}),
      ...(verb === "approve" && opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
    };
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
    if (!res.ok) return { ok: false, status: res.status, error: body.error ?? `Request failed (${res.status})` };
    if (verb === "dismiss") return { ok: true, status: "dismissed" };
    return { ok: true, status: body.status === "awaiting-approval" ? "awaiting-approval" : "completed" };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
