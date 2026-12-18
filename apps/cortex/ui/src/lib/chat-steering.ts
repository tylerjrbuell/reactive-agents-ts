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

/** One steering message of the running turn (already submitted to `/chat/steer`). */
export interface SteerChip {
  readonly id: string;
  readonly text: string;
  readonly status: "queued" | "applied";
  /** The iteration whose model call was the first to see the message (`applied` only). */
  readonly iteration?: number;
}

/** One message queued in the composer while a turn runs: sent automatically on the next turn unless steered now. */
export interface QueuedTurnItem {
  readonly id: string;
  readonly text: string;
  /** True for plain messages that can be injected mid-run via Steer; false for slash commands / skills-only drafts. */
  readonly steerable: boolean;
  /** True while a Steer click for this item is in flight. */
  readonly steering?: boolean;
}

/** A steering message the kernel applied, as the turn keeps it (the trace's steering row). */
export interface SteeringRow {
  readonly id: string;
  readonly iteration: number;
  /** What the user sent; absent when the server no longer held the text. */
  readonly text?: string;
}

/** What the steering and next-turn queue state of one session holds. */
export interface SteeringState {
  readonly chips: readonly SteerChip[];
  /** Messages queued to send automatically on the next available turn (or injected immediately via Steer). */
  readonly queued: readonly QueuedTurnItem[];
  /** Texts the finished turn did not apply, oldest first: they go out ahead of queued plain messages. */
  readonly unconsumed: readonly string[];
  /** How many turns of this session have ended: a steer request sent in an earlier turn that answers late is stale (`chipQueued`). */
  readonly ended: number;
  /** The run the live turn runs under (the stream's `ChatRunStarted`); a steer request names it. Absent between turns and before the run starts. */
  readonly runId?: string;
}

/** No chips, nothing queued, nothing left over. */
export const EMPTY_STEERING: SteeringState = { chips: [], queued: [], unconsumed: [], ended: 0 };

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

/** The turn ended: its chips go (applied ones live on in the turn's trace), queued next-turn items stay, and what it left unapplied is kept for the next turn. */
export function steeringEnded(state: SteeringState, unconsumed: readonly string[]): SteeringState {
  return { ...state, chips: [], unconsumed: [...state.unconsumed, ...unconsumed], ended: state.ended + 1, runId: undefined };
}

let nextQueuedSeq = 0;

/**
 * Add `text` to the session's next-turn queue. Blank input is ignored. Plain messages are marked
 * `steerable: true` so the user can inject them immediately with the Steer button; slash commands
 * wait for the next turn.
 */
export function enqueueTurnMessage(
  state: SteeringState,
  text: string,
  opts?: { readonly id?: string; readonly steerable?: boolean },
): SteeringState {
  const trimmed = text.trim();
  if (trimmed === "") return state;
  const id = opts?.id ?? `q-${Date.now()}-${++nextQueuedSeq}`;
  const steerable = opts?.steerable ?? !isSlashCommand(trimmed);
  return { ...state, queued: [...state.queued, { id, text: trimmed, steerable }] };
}

/** Remove one queued message by id; returns `state` unchanged when absent. */
export function removeQueuedMessage(state: SteeringState, id: string): SteeringState {
  if (!state.queued.some((q) => q.id === id)) return state;
  return { ...state, queued: state.queued.filter((q) => q.id !== id) };
}

/** Drop every queued next-turn message. */
export function clearQueuedMessages(state: SteeringState): SteeringState {
  if (state.queued.length === 0) return state;
  return { ...state, queued: [] };
}

/** Mark a queued message as actively being steered into the running turn (or restore it on refusal). */
export function markQueuedSteering(state: SteeringState, id: string, steering: boolean): SteeringState {
  if (!state.queued.some((q) => q.id === id)) return state;
  return { ...state, queued: state.queued.map((q) => (q.id === id ? { ...q, steering } : q)) };
}

/**
 * Promote any unconsumed steering messages from a finished turn into the front of the visible
 * queue so they are never hidden when auto-send is paused (user stop, error, or failed run).
 */
export function promoteUnconsumedToQueue(state: SteeringState): SteeringState {
  const clean = state.unconsumed.map((t) => t.trim()).filter((t) => t !== "");
  if (clean.length === 0) return state.unconsumed.length === 0 ? state : { ...state, unconsumed: [] };
  const promoted: QueuedTurnItem[] = clean.map((text, i) => ({
    id: `unconsumed-${state.ended}-${i}-${++nextQueuedSeq}`,
    text,
    steerable: !isSlashCommand(text),
  }));
  return { ...state, unconsumed: [], queued: [...promoted, ...state.queued] };
}

/**
 * Pop the next message to dispatch automatically on the next available turn (FIFO).
 * A queued slash command at the head runs first and alone (text ahead of it would turn it into plain
 * text); otherwise unconsumed steering from the previous turn goes ahead of queued messages.
 */
export function takeNextQueued(state: SteeringState): { readonly next: QueuedTurnItem | null; readonly state: SteeringState } {
  const head = state.queued[0];
  if (head !== undefined && isSlashCommand(head.text)) {
    return { next: head, state: { ...state, queued: state.queued.slice(1) } };
  }
  const cleanUnconsumed = state.unconsumed.map((t) => t.trim()).filter((t) => t !== "");
  if (cleanUnconsumed.length > 0) {
    return {
      next: { id: `unconsumed-${state.ended}`, text: cleanUnconsumed.join("\n"), steerable: true },
      state: { ...state, unconsumed: [] },
    };
  }
  if (head !== undefined) {
    return { next: head, state: { ...state, queued: state.queued.slice(1) } };
  }
  return { next: null, state };
}

/** Ports for clicking the immediate Steer button on a queued message. */
export interface SteerQueuedPorts {
  readonly steer: (text: string) => Promise<SteerAnswer>;
  readonly setSteering: (id: string, steering: boolean) => void;
  readonly remove: (id: string) => void;
  readonly refuse: (message: string) => void;
  /** Called when the server says no turn is live (the run ended just as the user clicked Steer). */
  readonly onNoLiveRun?: (item: QueuedTurnItem) => void;
}

/**
 * Immediately inject a queued message into the running turn. Removes the item from the next-turn
 * queue once the server accepts it; on refusal or race, keeps it in the queue so it is never lost.
 */
export async function steerQueuedItem(
  item: QueuedTurnItem,
  ports: SteerQueuedPorts,
  prompt: string = item.text,
): Promise<SteerAnswer | null> {
  if (!item.steerable || item.steering === true) return null;
  ports.setSteering(item.id, true);
  const answer = await ports.steer(prompt);
  if (answer.ok) {
    ports.remove(item.id);
    return answer;
  }
  ports.setSteering(item.id, false);
  if (answer.reason === "no-live-run") {
    ports.onNoLiveRun?.(item);
  } else if (answer.reason !== "unreachable") {
    ports.refuse(answer.message);
  }
  return answer;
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
