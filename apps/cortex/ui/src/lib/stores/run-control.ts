/**
 * The Pause / Stop / Terminate requests of one desk run, with their pending state
 * (`run-control-state.ts`). A click shows "Pausing…" / "Stopping…" / "Terminating…" before the
 * request leaves; the server answers at once (the wait for the run runs on the server) and the
 * run's own status events end the pending state. A request the server did not accept rolls the
 * state back with a plain error. Used by `run-store.ts`, which feeds it the run's status.
 */
import { get, writable, type Readable } from "svelte/store";
import { CORTEX_SERVER_URL } from "../constants.js";
import { controlAckOf, deskInterruptToast } from "../run-controls.js";
import {
  ackControl,
  applyControlEvent,
  beginControl,
  settleControl,
  type ControlKind,
  type PendingControl,
  type RunControlEventFacts,
} from "../run-control-state.js";
import { appliedOf, type AppliedControl } from "../run-control-events.js";
import { toast } from "./toast-store.js";

/** What a run's controls need from their host. */
export interface RunControlDeps {
  readonly runId: string;
  readonly fetchFn: typeof fetch;
  /** A Pause the server could only do in process (no durable run): the run now reads paused. */
  readonly onPausedInProcess: () => void;
  readonly now?: () => number;
}

/** The run's controls: `pending` is what the header draws; `onStatus` / `onControlEvent` reconcile it. */
export interface RunControls {
  readonly pending: Readable<PendingControl | null>;
  /** The last control the framework reported as applied (`RunControlApplied`), with its latency; cleared by the next click. */
  readonly applied: Readable<AppliedControl | null>;
  pause(): Promise<void>;
  stop(): Promise<void>;
  terminate(): Promise<void>;
  /** The run's status changed (live event, or the row loaded): clears a control the run has answered. */
  onStatus(status: string): void;
  /** A framework `RunControlRequested` / `RunControlApplied` event (the one mapping from control events to UI state). */
  onControlEvent(ev: RunControlEventFacts): void;
}

const VERB: Record<ControlKind, string> = { pause: "pause", stop: "stop", terminate: "terminate" };

export function createRunControls(deps: RunControlDeps): RunControls {
  const now = deps.now ?? Date.now;
  const pending = writable<PendingControl | null>(null);
  const applied = writable<AppliedControl | null>(null);

  /** A control that was pending has landed (the run's status or the framework's Applied event said so). */
  function landed(before: PendingControl | null): void {
    // A Pause / Stop of a durable run that has now landed: the run was saved, so Continue works.
    if (before?.durable === true && before.kind !== "terminate") {
      const t = deskInterruptToast(before.kind, { ok: true, persisted: true });
      toast.success(t.title, t.detail);
    }
  }

  async function send(kind: ControlKind): Promise<void> {
    const before = get(pending);
    const next = beginControl(before, kind, now());
    if (next === null) return; // a repeat click: dropped
    applied.set(null);
    pending.set(next);
    const rollback = (): void => pending.set(before);
    try {
      const res = await deps.fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(deps.runId)}/${kind}`, { method: "POST" });
      const ack = await controlAckOf(res);
      if (!ack.ok) {
        rollback();
        toast.error(`Could not ${VERB[kind]} the run`, "The server did not accept it. The run is unchanged: try again, or Terminate.");
        return;
      }
      // Nothing live to control: the run had ended already, or (a Pause) can only be held in process.
      if (!ack.accepted) {
        pending.set(null);
        return;
      }
      if (kind === "pause" && !ack.pending) {
        // A Pause of a run without Durable runs holds the run in process: it reads paused now, and Resume releases it.
        pending.set(null);
        deps.onPausedInProcess();
        const t = deskInterruptToast("pause", { ok: true, persisted: false });
        toast.warning(t.title, t.detail);
        return;
      }
      pending.update((p) => ackControl(p, ack));
    } catch {
      rollback();
      toast.error(`Could not ${VERB[kind]} the run`, "The server did not answer. The run is unchanged: try again, or Terminate.");
    }
  }

  return {
    pending: { subscribe: pending.subscribe },
    applied: { subscribe: applied.subscribe },
    pause: () => send("pause"),
    stop: () => send("stop"),
    terminate: () => send("terminate"),
    onStatus(status) {
      const before = get(pending);
      const after = settleControl(before, status);
      if (after === before) return;
      pending.set(after);
      landed(before);
    },
    onControlEvent(ev) {
      const before = get(pending);
      const after = applyControlEvent(before, ev);
      const done = appliedOf(ev);
      // The framework's own word that the run honoured the control ends the pending state and carries the latency.
      if (done !== null) applied.set(done);
      if (after === before) return;
      pending.set(after);
      if (done !== null) landed(before);
    },
  };
}
