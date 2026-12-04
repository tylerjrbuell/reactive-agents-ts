/**
 * Steering messages in the chat: user input sent to the turn that is running (the framework's
 * `RunHandle.steer`), applied by the kernel before its next model call. Pure state and wire reads;
 * the fetch and the store live in `stores/chat-steering.ts`.
 *
 * A message is a chip under the composer: `queued` when the server accepted it, `applied` once the
 * stream reports `SteeringApplied` (`{ id, iteration }`). A message the run ended without applying
 * comes back on `StreamCompleted` / `StreamCancelled` as `unconsumedSteering` and is sent again as
 * the next chat turn.
 */

/** One steering message of the running turn. */
export interface SteerChip {
  readonly id: string;
  readonly text: string;
  readonly status: "queued" | "applied";
  /** The iteration whose model call was the first to see the message (`applied` only). */
  readonly iteration?: number;
}

/** A steering message the kernel applied, as the turn keeps it (the trace's steering row). */
export interface SteeringRow {
  readonly id: string;
  readonly iteration: number;
  /** What the user sent; absent when the server no longer held the text. */
  readonly text?: string;
}

/** What the steering state of one session holds. */
export interface SteeringState {
  readonly chips: readonly SteerChip[];
  /** Texts the finished turn did not apply, oldest first: they go out as the next chat turn. */
  readonly unconsumed: readonly string[];
}

/** No chips, nothing left over. */
export const EMPTY_STEERING: SteeringState = { chips: [], unconsumed: [] };

/** What the stream says about steering. */
export type SteeringSignal =
  | { readonly kind: "applied"; readonly id: string; readonly iteration: number; readonly text?: string }
  | { readonly kind: "ended"; readonly unconsumed: readonly string[] };

/** The server accepted `text` as steering message `id`: a `queued` chip. */
export function chipQueued(state: SteeringState, id: string, text: string): SteeringState {
  if (state.chips.some((c) => c.id === id)) return state;
  return { ...state, chips: [...state.chips, { id, text, status: "queued" }] };
}

/**
 * The kernel applied message `id` at `iteration`. A message this page never queued (the page
 * re-attached to the turn) is added as applied when the event carries its text.
 */
export function chipApplied(state: SteeringState, id: string, iteration: number, text?: string): SteeringState {
  if (state.chips.some((c) => c.id === id)) {
    return { ...state, chips: state.chips.map((c) => (c.id === id ? { ...c, status: "applied", iteration } : c)) };
  }
  if (text === undefined) return state;
  return { ...state, chips: [...state.chips, { id, text, status: "applied", iteration }] };
}

/** The turn ended: its chips go (applied ones live on in the turn's trace) and what it left unapplied is kept for the next turn. */
export function steeringEnded(state: SteeringState, unconsumed: readonly string[]): SteeringState {
  return { chips: [], unconsumed: [...state.unconsumed, ...unconsumed] };
}

/** The chip's one-line status. */
export function chipLabel(chip: SteerChip): string {
  return chip.status === "applied" && chip.iteration !== undefined ? `Applied at iteration ${chip.iteration}` : "Queued";
}

/** Apply a stream signal to the session's state. */
export function steeringAfter(state: SteeringState, signal: SteeringSignal): SteeringState {
  return signal.kind === "applied" ? chipApplied(state, signal.id, signal.iteration, signal.text) : steeringEnded(state, signal.unconsumed);
}

/**
 * The next chat turn's text from the messages a turn left unapplied: in the order they were sent,
 * one per line, ahead of anything already waiting in the composer's queue. `null` when none.
 */
export function followUpText(unconsumed: readonly string[], alreadyQueued: string | null): string | null {
  const parts = [...unconsumed.map((t) => t.trim()), ...(alreadyQueued !== null ? [alreadyQueued.trim()] : [])].filter((t) => t !== "");
  return parts.length === 0 ? null : parts.join("\n");
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null;

/**
 * Read steering out of a stream event, or `null` when the event says nothing about it. A turn's
 * last event (completed, cancelled, errored) is `ended`, with the messages it did not apply. The wire
 * union of ui-core does not list these fields, so the event is read as data.
 */
export function steeringSignalOf(event: unknown): SteeringSignal | null {
  if (!isRecord(event)) return null;
  const tag = event["_tag"];
  if (tag === "SteeringApplied") {
    const id = event["id"];
    const iteration = event["iteration"];
    if (typeof id !== "string" || typeof iteration !== "number") return null;
    const text = event["text"];
    return { kind: "applied", id, iteration, ...(typeof text === "string" ? { text } : {}) };
  }
  if (tag === "StreamCompleted" || tag === "StreamCancelled" || tag === "StreamError") {
    const left = event["unconsumedSteering"];
    const unconsumed = Array.isArray(left)
      ? left.flatMap((m): string[] => (isRecord(m) && typeof m["text"] === "string" && m["text"].trim() !== "" ? [m["text"]] : []))
      : [];
    return { kind: "ended", unconsumed };
  }
  return null;
}

/** Add an applied message to the turn's steering rows (a repeat of the same id is ignored). */
export function rowsAfter(rows: readonly SteeringRow[], signal: SteeringSignal): readonly SteeringRow[] {
  if (signal.kind !== "applied" || rows.some((r) => r.id === signal.id)) return rows;
  return [...rows, { id: signal.id, iteration: signal.iteration, ...(signal.text !== undefined ? { text: signal.text } : {}) }];
}

/** What {@link steerOrPark} needs from the panel. */
export interface SteerPorts {
  /** Ask the server to steer the running turn with `text`. */
  readonly steer: (text: string) => Promise<SteerAnswer>;
  /** Park `text` for the composer's queue: it goes out as a new turn when the run ends. */
  readonly park: (text: string) => void;
  /** Put `text` back in the composer (nothing was sent). */
  readonly restore: (text: string) => void;
  /** Tell the user why the message was not taken. */
  readonly refuse: (message: string) => void;
}

/**
 * Enter while a turn runs: steer it. When no turn is live any more (it ended a moment ago) or the
 * server did not answer, the text is parked and goes out as a new turn; a refusal that retrying
 * the same text cannot fix (queue full, too long) puts the text back in the composer with the reason.
 */
export async function steerOrPark(text: string, ports: SteerPorts): Promise<void> {
  const answer = await ports.steer(text);
  if (answer.ok) return;
  if (answer.reason === "no-live-run" || answer.reason === "unreachable") {
    ports.park(text);
    return;
  }
  ports.restore(text);
  ports.refuse(answer.message);
}

/** Why the server refused a steering message. */
export type SteerRefusal = "no-live-run" | "queue-full" | "too-long" | "empty";

/** The steer route's answer. */
export type SteerAnswer =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: SteerRefusal | "unreachable"; readonly message: string };

/** Read the route's JSON answer (a 200 receipt, or a 409 / 422 refusal body) into a {@link SteerAnswer}. */
export function steerAnswerOf(status: number, body: unknown): SteerAnswer {
  const b = isRecord(body) ? body : {};
  if (status >= 200 && status < 300 && b["accepted"] === true && typeof b["id"] === "string") return { ok: true, id: b["id"] };
  const reason = b["reason"];
  const message = typeof b["error"] === "string" ? b["error"] : "The message could not be sent";
  return isRefusal(reason) ? { ok: false, reason, message } : { ok: false, reason: "unreachable", message };
}

const isRefusal = (v: unknown): v is SteerRefusal => v === "no-live-run" || v === "queue-full" || v === "too-long" || v === "empty";
