import { isUserStopResult } from "@reactive-agents/ui-core";

/**
 * A run list row's status after a live event, mirroring the server's
 * `deriveRunStats` / `updateRunStats` rules: `AgentCompleted` sets completed or
 * failed (stopped when the user stopped or paused the run: an honest partial), `TaskFailed` sets failed, `ExecutionCancelled` (a chat turn stopped or
 * left mid-run), `AgentStopped` (desk Stop) and `AgentTerminated` (desk
 * Terminate) set stopped, `AgentAborted` (the run's effect failed without an
 * `AgentCompleted`) sets failed, stopped when its `reason` is a user stop or
 * terminate, or blocked when a guardrail ended it (`abortStatusOf`), and a
 * stopped or blocked run that then reports a failure keeps its status. `undefined` when the
 * event does not change the status. Pure.
 */
export function runStatusAfter(
  status: string,
  type: string,
  payload: Readonly<Record<string, unknown>>,
): string | undefined {
  // A run held at a human gate waits for the user: not running, not ended (the server's `RunPaused` rule).
  if (type === "RunPaused") {
    const held = awaitingStatusOf(payload);
    return held === status ? undefined : held;
  }
  // The resumed segment of a held run reports again: live. Never reopens an ended run.
  if ((type === "AgentStarted" || type === "ReasoningIterationProgress") && isAwaitingStatus(status)) return "live";
  const next =
    type === "AgentCompleted"
      ? payload.success === false
        ? isUserStopResult(payload)
          ? "stopped"
          : "failed"
        : "completed"
      : type === "SubAgentCompleted"
        ? payload.success === false
          ? "failed"
          : "completed"
        : type === "SubAgentFailed" || type === "TaskFailed"
          ? "failed"
          : type === "AgentAborted"
            ? abortStatusOf(payload)
            : type === "ExecutionCancelled" || type === "AgentStopped" || type === "AgentTerminated"
              ? "stopped"
              : undefined;
  if (next === undefined) return undefined;
  const settled = next === "failed" && (status === "stopped" || status === "blocked") ? status : next;
  return settled === status ? undefined : settled;
}

/** True for a run held at a human gate (`awaiting-approval`, `awaiting-interaction`): waiting on the user, not running. */
export function isAwaitingStatus(status: string | undefined): boolean {
  return status === "awaiting-approval" || status === "awaiting-interaction";
}

/** The status a `RunPaused` leaves, from its `gate`. */
export function awaitingStatusOf(payload: Readonly<Record<string, unknown>>): "awaiting-approval" | "awaiting-interaction" {
  return payload.gate === "approval" ? "awaiting-approval" : "awaiting-interaction";
}

/**
 * The status an `AgentAborted` leaves: `stopped` when the runtime says a user
 * stop or terminate ended it (`reason`), `blocked` when a guardrail did
 * (`reason: "guardrail"`), else `failed`. The server's `deriveRunStats` and the
 * run view's `deriveStatus` use the same rule.
 */
export function abortStatusOf(payload: Readonly<Record<string, unknown>>): "stopped" | "blocked" | "failed" {
  if (payload.reason === "user-stop" || payload.reason === "terminate") return "stopped";
  return payload.reason === "guardrail" ? "blocked" : "failed";
}
