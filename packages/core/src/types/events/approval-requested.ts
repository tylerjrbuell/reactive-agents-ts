/**
 * Live human-gate approval event published onto the core EventBus when a run
 * (or a sub-agent inside one) begins waiting for a human approval decision.
 * Kept in its own module so `core-events.ts` stays under its 1,000-LOC ceiling.
 */
import type { PauseReasonKind, PendingApprovalBatch } from "../trust-grant.js";

/**
 * Emitted onto EventBus when a live human gate begins waiting for an approval
 * decision (including sub-agent waits under durable or live parent runs).
 */
export interface ApprovalRequestedEvent {
  readonly _tag: "ApprovalRequested";
  /** Run identifier that owns the wait (for a sub-agent, its root run id). */
  readonly runId: string;
  /** Task identifier correlating the event on the bus (matches `runId`). */
  readonly taskId: string;
  /** Unique gate identifier for this pending approval request. */
  readonly gateId: string;
  /** Name of the gated tool awaiting approval. */
  readonly toolName: string;
  /** Arguments supplied to the gated tool call. */
  readonly args: unknown;
  /** Sub-agent name when the gated call runs inside a sub-agent; absent for root calls. */
  readonly subAgent?: string;
  /** Structured reason why approval was required, when known. */
  readonly pauseReasonKind?: PauseReasonKind;
  /** Classified tool effect (`read`, `write`, `destructive`, `unknown`), when known. */
  readonly effect?: string;
  /** Human-readable explanation of why approval is required, when known. */
  readonly reason?: string;
  /** Coalesced batch of gated calls awaiting approval in this turn, when applicable. */
  readonly batch?: PendingApprovalBatch;
  /** Epoch-ms timestamp when the approval wait started. */
  readonly timestamp: number;
}
