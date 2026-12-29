/**
 * Helpers for extracting and safely notifying post-run outcomes from
 * {@link GatewayProcessManager} one-shot `agent.run()` executions.
 */
import { isUserStopResult, type RunCompletionLike } from "@reactive-agents/ui-core";
import { cortexLog, formatErrorDetails } from "../cortex-log.js";

/** Post-run outcome delivered to `GatewayProcessManager.fireTrigger(..., { onRunCompleted })`. */
export interface GatewayRunCompletedOutcome {
  readonly runId: string;
  readonly agentId: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly output?: string;
  readonly error?: string;
  readonly durationMs?: number;
  /** How the loop ended (`max_iterations`, `final_answer`, `user-stop`, ...), when the result says. */
  readonly terminatedBy?: string;
  /** Total tokens the run spent, when the result reports it. */
  readonly tokensUsed?: number;
}

/** How a finished `agent.run()` result reads: ended well, stopped by user, ended badly, or paused for a person. */
export interface GatewayRunClassification {
  readonly status: "completed" | "failed" | "stopped" | "paused";
  readonly output?: string;
  /** The exact failure reason; present iff `status === "failed"`. */
  readonly error?: string;
  readonly terminatedBy?: string;
  readonly tokensUsed?: number;
}

/** Loop endings that mean the user explicitly stopped or terminated the run. */
const STOPPED_TERMINATIONS: ReadonlySet<string> = new Set([
  "user-stop",
  "user_stop",
  "user-stopped",
  "user_stopped",
  "terminate",
  "stopped",
  "cancelled",
]);

/** Loop endings that mean the agent did NOT deliver an answer. */
const FAILED_TERMINATIONS: ReadonlySet<string> = new Set([
  "max_iterations",
  "guard_stop",
  "budget_exceeded",
  "llm_error",
  "abstained",
]);

/**
 * Truthfully classify an `agent.run()` result. A run stopped by the user (`terminatedBy: "user-stop"`,
 * `status: "stopped"`, or a `user-stopped` stop record) is `stopped` — never `failed` or `completed`.
 * A run that hit `max_iterations`, reported `success: false`, `outcome: "failed"`, an `error`, or ended
 * on a failure termination is `failed` with the exact reason: never `completed`. A result paused for
 * approval or a question is `paused` (no delivery until it is resolved and finishes).
 */
export function classifyGatewayRunResult(result: unknown): GatewayRunClassification {
  const r = (result && typeof result === "object" ? result : {}) as {
    readonly success?: unknown;
    readonly status?: unknown;
    readonly outcome?: unknown;
    readonly terminatedBy?: unknown;
    readonly reason?: unknown;
    readonly error?: unknown;
    readonly abstention?: { readonly reason?: unknown } | null;
    readonly metadata?: { readonly tokensUsed?: unknown } | null;
  };
  const output = extractGatewayRunOutput(result);
  const terminatedBy = typeof r.terminatedBy === "string" && r.terminatedBy !== "" ? r.terminatedBy : undefined;
  const reason = typeof r.reason === "string" && r.reason !== "" ? r.reason : undefined;
  const tokens = r.metadata?.tokensUsed;
  const tokensUsed = typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
  const extras = {
    ...(output !== undefined ? { output } : {}),
    ...(terminatedBy !== undefined ? { terminatedBy } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
  };
  if (r.status === "awaiting-approval" || r.status === "awaiting-interaction") {
    return { status: "paused", ...extras };
  }
  const stoppedByTermination =
    (terminatedBy !== undefined && STOPPED_TERMINATIONS.has(terminatedBy)) ||
    (reason !== undefined && STOPPED_TERMINATIONS.has(reason));
  if (
    r.status === "stopped" ||
    r.status === "cancelled" ||
    r.outcome === "stopped" ||
    r.outcome === "cancelled" ||
    stoppedByTermination ||
    isUserStopResult(r as RunCompletionLike)
  ) {
    return { status: "stopped", ...extras };
  }
  const explicitError = typeof r.error === "string" && r.error.trim() !== "" ? r.error.trim() : undefined;
  const failedByTermination = terminatedBy !== undefined && FAILED_TERMINATIONS.has(terminatedBy);
  if (r.success === false || r.outcome === "failed" || explicitError !== undefined || failedByTermination) {
    const abstainReason = typeof r.abstention?.reason === "string" ? r.abstention.reason : undefined;
    const error =
      explicitError ??
      (terminatedBy === "max_iterations"
        ? "Run ended without finishing: it hit the iteration limit (max_iterations)."
        : terminatedBy === "abstained"
          ? `Run abstained${abstainReason ? `: ${abstainReason}` : ""}.`
          : terminatedBy !== undefined
            ? `Run did not complete (terminated by ${terminatedBy}).`
            : "Run did not complete (the agent reported failure).");
    return { status: "failed", error, ...extras };
  }
  return { status: "completed", ...extras };
}

/** Extract trimmed text output from a completed `agent.run()` result. */
export function extractGatewayRunOutput(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as {
    readonly output?: unknown;
    readonly debrief?: { readonly summary?: unknown } | null;
    readonly object?: unknown;
  };
  if (typeof r.output === "string" && r.output.trim().length > 0) {
    return r.output.trim();
  }
  if (typeof r.debrief?.summary === "string" && r.debrief.summary.trim().length > 0) {
    return r.debrief.summary.trim();
  }
  if (r.object !== undefined) {
    try {
      const serialized = JSON.stringify(r.object);
      if (serialized && serialized.length > 0) return serialized;
    } catch {
      /* ignore non-serializable object */
    }
  }
  return undefined;
}

/** Extract a concise error message without introducing a new `instanceof *Error` check. */
export function extractGatewayRunErrorMessage(err: unknown): string {
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

/** Invoke an optional `onRunCompleted` callback safely so sync throws or rejected promises never leak. */
export function notifyGatewayRunCompleted(
  onRunCompleted: ((outcome: GatewayRunCompletedOutcome) => void | Promise<void>) | undefined,
  outcome: GatewayRunCompletedOutcome,
  agentName: string,
): void {
  if (!onRunCompleted) return;
  try {
    const maybePromise = onRunCompleted(outcome);
    if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
      void (maybePromise as Promise<void>).catch((cbErr) => {
        cortexLog("warn", "gateway", `onRunCompleted callback failed for "${agentName}"`, {
          agentId: outcome.agentId,
          runId: outcome.runId,
          ...formatErrorDetails(cbErr),
        });
      });
    }
  } catch (cbErr) {
    cortexLog("warn", "gateway", `onRunCompleted callback threw for "${agentName}"`, {
      agentId: outcome.agentId,
      runId: outcome.runId,
      ...formatErrorDetails(cbErr),
    });
  }
}
