/**
 * Helpers for extracting and safely notifying post-run outcomes from
 * {@link GatewayProcessManager} one-shot `agent.run()` executions.
 */
import { cortexLog, formatErrorDetails } from "../cortex-log.js";

/** Post-run outcome delivered to `GatewayProcessManager.fireTrigger(..., { onRunCompleted })`. */
export interface GatewayRunCompletedOutcome {
  readonly runId: string;
  readonly agentId: string;
  readonly status: "completed" | "failed";
  readonly output?: string;
  readonly error?: string;
  readonly durationMs?: number;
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
