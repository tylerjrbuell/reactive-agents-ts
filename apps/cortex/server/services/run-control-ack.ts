/**
 * The answer to a Pause / Stop / Terminate request. The routes answer as soon as the control is
 * accepted: the framework only honours a stop at its next step, so the wait for the run to end
 * never sits on the request. The end arrives by push (the run's own stop events over the live
 * WebSocket; a chat turn's stream closing). `requestedAt` is the server's clock at the request, the
 * same field the framework's later `RunControlRequested` event will carry.
 */
import type { InterruptOutcome } from "./run-interrupt.js";

/** What a person asked of a running run. */
export type RunControlKind = "pause" | "stop" | "terminate";

/** The wire body of an accepted control request. */
export interface RunControlAck {
  readonly ok: true;
  readonly runId: string;
  readonly kind: RunControlKind;
  /** The run was live when asked (`false`: it had already ended; nothing was done). */
  readonly accepted: boolean;
  /**
   * `pending`: a live durable run was asked to end with a saved place to continue from, and that is
   * still under way; `not-live`: no durable run to wait for. (`persisted` is never known at the ack.)
   */
  readonly outcome: InterruptOutcome;
  /** Kept for older clients: `true` only when the run's end was already saved (the runner answers `pending` instead, so normally `false`). */
  readonly persisted: boolean;
  readonly requestedAt: number;
}

/** Build the ack for a control request on a run. */
export const runControlAck = (
  kind: RunControlKind,
  runId: string,
  live: boolean,
  outcome: InterruptOutcome,
  requestedAt: number = Date.now(),
): RunControlAck => ({ ok: true, runId, kind, accepted: live, outcome, persisted: outcome === "persisted", requestedAt });
