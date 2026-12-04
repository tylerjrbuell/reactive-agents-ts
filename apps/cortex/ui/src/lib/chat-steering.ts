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

import type { SteeringReceipt } from "@reactive-agents/ui-core";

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
  /** How many turns of this session have ended: a steer request sent in an earlier turn that answers late is stale (`chipQueued`). */
  readonly ended: number;
  /** The run the live turn runs under (the stream's `ChatRunStarted`); a steer request names it. Absent between turns and before the run starts. */
  readonly runId?: string;
}

/** No chips, nothing left over. */
export const EMPTY_STEERING: SteeringState = { chips: [], unconsumed: [], ended: 0 };

/** What the stream says about steering. */
export type SteeringSignal =
  | { readonly kind: "run"; readonly runId: string }
  | { readonly kind: "applied"; readonly id: string; readonly iteration: number; readonly text?: string }
  | { readonly kind: "ended"; readonly unconsumed: readonly string[] };

/**
 * The server accepted `text` as steering message `id`: a `queued` chip.
 *
 * @param sentDuring - `state.ended` when the request left. If the turn ended while the answer was
 *   in flight, the turn's own end already settled the message (applied in its trace, or returned as
 *   unapplied and sent as the next turn), so a chip now would stay "Queued" forever: none is added.
 */
export function chipQueued(state: SteeringState, id: string, text: string, sentDuring?: number): SteeringState {
  if (sentDuring !== undefined && sentDuring !== state.ended) return state;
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
  return { chips: [], unconsumed: [...state.unconsumed, ...unconsumed], ended: state.ended + 1 };
}

/** The chip's one-line status. */
export function chipLabel(chip: SteerChip): string {
  return chip.status === "applied" && chip.iteration !== undefined ? `Applied at iteration ${chip.iteration}` : "Queued";
}

/** Apply a stream signal to the session's state. */
export function steeringAfter(state: SteeringState, signal: SteeringSignal): SteeringState {
  if (signal.kind === "run") return { ...state, runId: signal.runId };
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

/** `true` for composer text the chat reads as a slash command: it only works as the first characters of a turn. */
export const isSlashCommand = (text: string): boolean => text.trimStart().startsWith("/");

/**
 * What goes out as the next turn, and which unapplied messages wait for the one after it. A parked
 * slash command is sent alone and first (text placed ahead of it would turn it into plain text); the
 * unapplied messages follow as the turn after. Anything else is one turn ({@link followUpText}).
 */
export function followUpPlan(unconsumed: readonly string[], alreadyQueued: string | null): { readonly send: string | null; readonly keep: readonly string[] } {
  if (alreadyQueued !== null && isSlashCommand(alreadyQueued)) return { send: alreadyQueued.trim(), keep: unconsumed };
  return { send: followUpText(unconsumed, alreadyQueued), keep: [] };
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
  if (tag === "ChatRunStarted") {
    const runId = event["runId"];
    return typeof runId === "string" && runId !== "" ? { kind: "run", runId } : null;
  }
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

/** One short sentence per refusal reason (the words the server's route also uses). */
const REFUSAL_TEXT: Readonly<Record<SteerRefusal | "unreachable", string>> = {
  "no-live-run": "No turn is running in this chat: send the message as a new turn",
  "queue-full": "Too many steering messages are waiting for this run: wait for it to apply some",
  "too-long": "That message is too long to steer a running turn",
  empty: "Nothing to send",
  unreachable: "The server did not answer",
};

/**
 * Read the receipt ui-core's `createSteer` returns (it owns the transport and the mapping of a network
 * error, a 5xx or a reply that is not JSON to `unreachable`) as a {@link SteerAnswer} with words for the user.
 */
export function steerAnswerOf(receipt: SteeringReceipt): SteerAnswer {
  return receipt.accepted ? { ok: true, id: receipt.id } : { ok: false, reason: receipt.reason, message: REFUSAL_TEXT[receipt.reason] };
}
