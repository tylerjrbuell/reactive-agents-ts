import { isUserStopResult } from "@reactive-agents/ui-core";
import { runErrorLine } from "./run-error.js";
import { isPolicyRefused, type PillToolCallLike } from "./turn-receipt-pill.js";

/** The toast a run's end deserves (`info`: a run the user stopped, neither a success nor an error). */
export type RunEndToast = {
  readonly kind: "success" | "error" | "info";
  readonly title: string;
  /** The run's cause (first line, redacted) on a failure. */
  readonly message?: string;
  readonly href: string;
  /** One toast per run: a second end event for the same run replaces the first. */
  readonly key: string;
};

const POLICY_REFUSAL_TEXT =
  /\b(refused by policy|policy[- ]refused|denied by policy|blocked by policy|posture refusal|read-only (?:tool )?posture|read-only mode|outside working root)\b/i;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** True when a run ended in an expected policy/posture refusal rather than a crash. */
function isExpectedPolicyRefusal(payload: Readonly<Record<string, unknown>>): boolean {
  const toolCalls = Array.isArray(payload.toolCalls)
    ? (payload.toolCalls.filter(isRecord) as readonly PillToolCallLike[])
    : undefined;
  if (isPolicyRefused(payload, toolCalls).refused) return true;
  if (isRecord(payload.receipt) && isPolicyRefused(payload.receipt, toolCalls).refused) return true;
  if (isRecord(payload.outcome) && Array.isArray(payload.outcome.outstanding)) {
    if (
      payload.outcome.outstanding.some(
        (item) => typeof item === "string" && /^policy-refused\b/i.test(item.trim()),
      )
    ) {
      return true;
    }
  }
  if (typeof payload.error === "string" && POLICY_REFUSAL_TEXT.test(payload.error)) return true;
  if (typeof payload.reason === "string" && POLICY_REFUSAL_TEXT.test(payload.reason)) return true;
  return false;
}

/**
 * Toast for a live `AgentCompleted` / `TaskFailed` message, or `null` for any other
 * type (or an expected policy/posture refusal, which surfaces inline as `Refused by policy`).
 * A failed run's toast carries the run's error (e.g. the provider's message), so
 * "<name> failed" is never the whole story. Both end events of one run share a key.
 */
export function runEndToast(msg: {
  readonly type: string;
  readonly runId: string;
  readonly name: string;
  readonly payload: Readonly<Record<string, unknown>>;
}): RunEndToast | null {
  const href = `/run/${msg.runId}`;
  const key = `run-end:${msg.runId}`;
  const message = runErrorLine(msg.payload.error);
  if (msg.type === "AgentCompleted") {
    if (msg.payload.success !== false) return { kind: "success", title: `${msg.name} completed`, href, key };
    // A stop the user asked for is a partial result, not an error: a neutral toast, no cause.
    if (isUserStopResult(msg.payload)) return { kind: "info", title: `${msg.name} stopped`, href, key };
    // Expected posture/policy refusal is surfaced inline via the receipt pill, not a red crash toast.
    if (isExpectedPolicyRefusal(msg.payload)) return null;
    return { kind: "error", title: `${msg.name} failed`, ...(message ? { message } : {}), href, key };
  }
  if (msg.type === "TaskFailed") {
    if (isExpectedPolicyRefusal(msg.payload)) return null;
    return { kind: "error", title: `${msg.name} failed`, ...(message ? { message } : {}), href, key };
  }
  return null;
}
