/**
 * The framework's `RunControlRequested` / `RunControlApplied` events (a host asked a live run to pause,
 * stop or terminate; the run honoured it) as a UI reads them. This is the one place that knows their
 * wire shape (`packages/core/src/types/events/core-events.ts`): `kind` (`pause` | `stop` | `terminate`),
 * `requestedAt` on both, `appliedAt` and `latencyMs` on Applied. Everything else gets plain facts:
 *
 * - `controlFactsOf`: the facts `run-control-state.ts` `applyControlEvent` reduces into the pending state;
 * - `appliedOf` / `appliedNote`: "Stopped in 230 ms", shown beside the run header once a control landed;
 * - `controlRowOf` / `settleControlRows`: the Timeline rows (category `control`), with the latency on the
 *   Applied row and a plain "not applied" on a Requested row whose Applied never came.
 *
 * Pure. A run recorded before the framework emitted these has none of them: the optimistic pending state
 * (`beginControl` / `ackControl` / `settleControl`) still settles it, so nothing here is required.
 */
import type { ControlKind, RunControlEventFacts } from "./run-control-state.js";

/** A control the run honoured, with how long the run took. */
export interface AppliedControl {
  readonly kind: ControlKind;
  /** `appliedAt - requestedAt` in ms, when the event carried it. */
  readonly latencyMs?: number;
}

const KINDS: readonly string[] = ["pause", "stop", "terminate"];
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const kindOf = (v: unknown): ControlKind | undefined => (typeof v === "string" && KINDS.includes(v) ? (v as ControlKind) : undefined);

/** True for the two run-control event types. */
export const isControlEventType = (type: string): type is "RunControlRequested" | "RunControlApplied" =>
  type === "RunControlRequested" || type === "RunControlApplied";

/** The facts of a control event, or `null` when the event is not one (or names no known verb). */
export function controlFactsOf(type: string, payload: Readonly<Record<string, unknown>>): RunControlEventFacts | null {
  if (!isControlEventType(type)) return null;
  const kind = kindOf(payload.kind);
  if (kind === undefined) return null;
  const requestedAt = num(payload.requestedAt);
  if (type === "RunControlRequested") return { type, kind, ...(requestedAt !== undefined ? { at: requestedAt } : {}) };
  const appliedAt = num(payload.appliedAt);
  const latencyMs = num(payload.latencyMs) ?? (requestedAt !== undefined && appliedAt !== undefined ? appliedAt - requestedAt : undefined);
  return { type, kind, ...(appliedAt !== undefined ? { at: appliedAt } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}) };
}

/** The applied control an Applied event reports, else `null`. */
export function appliedOf(ev: RunControlEventFacts): AppliedControl | null {
  return ev.type === "RunControlApplied" ? { kind: ev.kind, ...(ev.latencyMs !== undefined ? { latencyMs: ev.latencyMs } : {}) } : null;
}

const PAST: Record<ControlKind, string> = { pause: "Paused", stop: "Stopped", terminate: "Terminated" };
const NOUN: Record<ControlKind, string> = { pause: "Pause", stop: "Stop", terminate: "Terminate" };

const ms = (n: number): string => (n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

/** "Stopped in 230 ms" (the framework's own latency), or just "Stopped" when it sent none. */
export function appliedNote(a: AppliedControl): string {
  return a.latencyMs !== undefined ? `${PAST[a.kind]} in ${ms(Math.max(0, a.latencyMs))}` : PAST[a.kind];
}

/** A wall-clock time with milliseconds, for the row detail. */
const clock = (t: number): string => new Date(t).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 });

/** The facts a control row's detail shows. */
export interface ControlRowFacts {
  readonly kind: ControlKind;
  readonly applied: boolean;
  readonly requestedAt?: number;
  readonly appliedAt?: number;
  readonly latencyMs?: number;
  /** Requested rows only: no Applied of the same kind followed and the run has ended. */
  readonly unapplied?: boolean;
}

/** The detail lines of a control row ("Requested 12:00:01.234", "Applied …", "Latency …"). */
export function controlDetailLines(f: ControlRowFacts): readonly string[] {
  const lines: string[] = [];
  if (f.requestedAt !== undefined) lines.push(`Requested ${clock(f.requestedAt)}`);
  if (f.appliedAt !== undefined) lines.push(`Applied ${clock(f.appliedAt)}`);
  if (f.latencyMs !== undefined) lines.push(`Latency ${ms(Math.max(0, f.latencyMs))}`);
  return lines;
}

/** A timeline row for a control event: the base fields every timeline row has, plus the control facts. */
export interface ControlTimelineRow {
  readonly id: string;
  readonly seq: number;
  readonly ts: number;
  readonly iteration: number;
  readonly category: "control";
  readonly kind: "run-control-applied" | "run-control-requested";
  readonly title: string;
  readonly control: ControlRowFacts;
}

/** A Timeline row for a control event, or `null` for any other event. */
export function controlRowOf(
  msg: { readonly type: string; readonly payload: Readonly<Record<string, unknown>>; readonly ts: number },
  seq: number,
  iteration: number,
): ControlTimelineRow | null {
  const facts = controlFactsOf(msg.type, msg.payload);
  if (facts === null) return null;
  const applied = facts.type === "RunControlApplied";
  const requestedAt = num(msg.payload.requestedAt) ?? (applied ? undefined : msg.ts);
  const appliedAt = applied ? (num(msg.payload.appliedAt) ?? msg.ts) : undefined;
  const control: ControlRowFacts = {
    kind: facts.kind,
    applied,
    ...(requestedAt !== undefined ? { requestedAt } : {}),
    ...(appliedAt !== undefined ? { appliedAt } : {}),
    ...(facts.latencyMs !== undefined ? { latencyMs: facts.latencyMs } : {}),
  };
  const title = applied
    ? `${NOUN[facts.kind]} applied${facts.latencyMs !== undefined ? ` · ${ms(Math.max(0, facts.latencyMs))} after the request` : ""}`
    : `${NOUN[facts.kind]} requested`;
  return {
    id: `${seq}-run-control-${applied ? "applied" : "requested"}`,
    seq,
    ts: appliedAt ?? msg.ts,
    iteration,
    category: "control",
    kind: applied ? "run-control-applied" : "run-control-requested",
    title,
    control,
  };
}

/**
 * Finish the control rows once all events are in: a Requested row with no later Applied of its kind says so.
 * While the run is live that is "waiting to apply"; once it ended it is "not applied" (the run ended another way,
 * or the framework did not record the Applied).
 */
export function settleControlRows<R extends { readonly seq: number; readonly title: string; readonly control?: ControlRowFacts | undefined }>(
  rows: readonly R[],
  runEnded: boolean,
): R[] {
  const applied = rows.filter((r) => r.control?.applied === true);
  return rows.map((r) => {
    const c = r.control;
    if (c === undefined || c.applied) return r;
    if (applied.some((a) => a.control?.kind === c.kind && a.seq > r.seq)) return r;
    return { ...r, title: `${NOUN[c.kind]} requested · ${runEnded ? "not applied" : "waiting to apply"}`, control: { ...c, unapplied: runEnded } };
  });
}
