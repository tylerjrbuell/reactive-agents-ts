/**
 * The pending state of a desk run's Pause / Stop / Terminate. The framework only honours a Pause or
 * Stop at its next step, so after a click the run can keep working for a while: the header must say
 * so at once ("Pausing…", "Stopping…", "Terminating…"), refuse a repeat click, and keep Terminate as
 * the way out. Pure rules; the requests live in the host app's run store.
 *
 * This module is the one place that turns control facts into UI state: the click (`beginControl`),
 * the server's ack (`ackControl`), the run's own status (`settleControl`) and, when the framework
 * publishes them, its `RunControlRequested` / `RunControlApplied` events (`applyControlEvent`).
 */

/** What a person asked of the running run. */
export type ControlKind = "pause" | "stop" | "terminate";

/** A control the person asked for that the run has not shown yet. */
export interface PendingControl {
  readonly kind: ControlKind;
  /** The click time (ms), later the server's `requestedAt` / the framework event's. */
  readonly requestedAt: number;
  /** The server is ending a live durable run with a saved place to continue from (Continue works when it lands). */
  readonly durable?: boolean;
}

/** How long a Pause / Stop may stay silent before the header explains the wait. */
export const CONTROL_NOTE_AFTER_MS = 1_500;

/** The button text while the control is pending. */
export const controlLabel = (kind: ControlKind): string => (kind === "pause" ? "Pausing…" : kind === "stop" ? "Stopping…" : "Terminating…");

/** The idle button text of a control. */
export const controlIdleLabel = (kind: ControlKind): string => (kind === "pause" ? "Pause" : kind === "stop" ? "Stop" : "Terminate");

/**
 * Whether the button of `kind` is off while `pending` is in flight (the same rules `beginControl`
 * drops clicks by): any pending control turns Pause off; Stop stays live while only a Pause is pending
 * (the escalation); Terminate is off only while a Terminate is pending.
 */
export function controlDisabled(kind: ControlKind, pending: ControlKind | null | undefined): boolean {
  if (pending === null || pending === undefined) return false;
  if (kind === "pause") return true;
  if (kind === "stop") return pending === "stop" || pending === "terminate";
  return pending === "terminate";
}

/**
 * The pending state after a click, or `null` when the click is dropped. One of each control at a
 * time; Stop while a Pause is pending and Terminate while either is pending are the escalations,
 * so they go through. Nothing follows a Terminate.
 */
export function beginControl(current: PendingControl | null, kind: ControlKind, now: number): PendingControl | null {
  if (current === null) return { kind, requestedAt: now };
  if (current.kind === "terminate" || current.kind === kind) return null;
  if (kind === "pause") return null;
  return { kind, requestedAt: now };
}

/** What the server's ack said (`outcome: "pending"` = a live durable run is ending at its next step). */
export interface ControlAckFacts {
  readonly accepted: boolean;
  readonly pending: boolean;
  readonly requestedAt?: number;
}

/** The pending state once the server has accepted the control; `null` when nothing was live to control. */
export function ackControl(current: PendingControl | null, ack: ControlAckFacts): PendingControl | null {
  if (current === null || !ack.accepted) return null;
  return { ...current, ...(ack.requestedAt !== undefined ? { requestedAt: ack.requestedAt } : {}), ...(ack.pending ? { durable: true } : {}) };
}

/**
 * The pending state after the run's status changed: a settled run has nothing pending, and a Pause
 * is answered once the run reads paused. A live run keeps it pending.
 */
export function settleControl(current: PendingControl | null, status: string): PendingControl | null {
  if (current === null) return null;
  if (status === "completed" || status === "failed" || status === "stopped" || status === "blocked") return null;
  if (current.kind === "pause" && status === "paused") return null;
  return current;
}

/** A control event of the framework (`RunControlRequested` / `RunControlApplied`), reduced to what the UI reads. */
export interface RunControlEventFacts {
  readonly type: "RunControlRequested" | "RunControlApplied";
  readonly kind: ControlKind;
  /** Requested: the request time (ms). Applied: the time the run honoured it. */
  readonly at?: number;
  /** Applied only: how long the run took to honour the request (ms). */
  readonly latencyMs?: number;
}

/** The pending state after a framework control event: Requested shows it (a control from another tab or client), Applied clears it. */
export function applyControlEvent(current: PendingControl | null, ev: RunControlEventFacts): PendingControl | null {
  if (ev.type === "RunControlApplied") return current !== null && current.kind !== ev.kind ? current : null;
  if (current !== null) return current;
  return { kind: ev.kind, requestedAt: ev.at ?? 0 };
}

/**
 * The plain sentence shown beside the buttons once a control has been pending for a while, or
 * `null` before that. A Terminate has the sentence too (it aborts the call, then tears the run down).
 */
export function controlNote(current: PendingControl | null, now: number): string | null {
  if (current === null || now - current.requestedAt < CONTROL_NOTE_AFTER_MS) return null;
  if (current.kind === "terminate") return "Aborting the in-flight call and closing the run.";
  const verb = current.kind === "pause" ? "pause" : "stop";
  // The framework cuts an in-flight model call at once, so a wait this long is a running tool; only Terminate cuts that.
  return `Waiting for the running tool to finish before it can ${verb}. Terminate ends it now.`;
}
