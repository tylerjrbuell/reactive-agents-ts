/**
 * Steering a chat turn that is running: the live turn's `RunHandle.steer` (the framework queues
 * the text as user input and the kernel applies it before its next model call). A session has at
 * most one streamed turn, so the registry holds one steer function per session while that turn
 * streams (`attach` before the stream starts, the returned function on its end).
 *
 * The framework's stream event `SteeringApplied` carries only the message id and the iteration;
 * the text the user sent is kept here so the stored trace and a re-attached page can show it.
 */
import type { SteeringReceipt } from "@reactive-agents/runtime";
import type { ChatRunStarted } from "./chat-detached-turn.js";

/** The live turn's `RunHandle.steer`. */
export type SteerFn = (text: string) => SteeringReceipt;

/** Why a steering message was refused: the framework's reasons (`SteeringRejection`). */
export type SteerRejection = Extract<SteeringReceipt, { accepted: false }>["reason"];

/** Answers of the steer route by refusal reason: a full queue or no live turn is a state clash (409); a bad text is 422. */
export const steerStatusOf = (reason: SteerRejection): 409 | 422 =>
  reason === "empty" || reason === "too-long" ? 422 : 409;

/** One short sentence per refusal reason, for the route's error body. */
export const steerRefusalText = (reason: SteerRejection): string => {
  switch (reason) {
    case "no-live-run": return "No turn is running in this chat: send the message as a new turn";
    case "queue-full": return "Too many steering messages are waiting for this run: wait for it to apply some";
    case "too-long": return "That message is too long to steer a running turn";
    case "empty": return "Nothing to send";
  }
};

/**
 * A `SteeringApplied` stream event with the text the user sent added (`text`), so a page that
 * re-attached to the turn can name the message; any other event passes through unchanged.
 */
export function withSteeringText<E extends { readonly _tag: string }>(
  event: E,
  textOf: (id: string) => string | undefined,
): E {
  if (event._tag !== "SteeringApplied") return event;
  const e = event as E & { readonly id?: unknown };
  const text = typeof e.id === "string" ? textOf(e.id) : undefined;
  return text === undefined ? event : { ...event, text };
}

/** Texts kept per turn, newest 64 at most (the framework queues a handful at a time). */
const MAX_TEXTS = 64;

export class ChatTurnSteering {
  private readonly live = new Map<string, SteerFn>();
  /** The run each session's live turn runs under, as the bus reported it. */
  private readonly runs = new Map<string, string>();
  private readonly texts = new Map<string, Map<string, string>>();

  /** Register the session's running turn; returns the function that unregisters it (and forgets its texts). */
  attach(sessionId: string, steer: SteerFn): () => void {
    this.live.set(sessionId, steer);
    return () => {
      if (this.live.get(sessionId) === steer) {
        this.live.delete(sessionId);
        this.runs.delete(sessionId);
      }
      this.texts.delete(sessionId);
    };
  }

  /**
   * Record the run the live turn runs under (`runId`, from the chat ingest's open root) and, the first time it
   * is seen, yield {@link ChatRunStarted} so the page can name the run when it steers. Yields nothing while
   * the run is unknown or unchanged.
   */
  *announce(sessionId: string, runId: string | undefined): Generator<ChatRunStarted> {
    if (runId === undefined || this.runs.get(sessionId) === runId) return;
    this.runs.set(sessionId, runId);
    yield { _tag: "ChatRunStarted", runId };
  }

  /** The run the session's live turn runs under, once announced; `undefined` before that and between turns. */
  runOf(sessionId: string): string | undefined {
    return this.runs.get(sessionId);
  }

  /**
   * Stream the turn's `handle` and take steering for it while it streams: the session's `steer` is
   * registered when the stream starts and released when it ends (or is closed early). Each
   * `SteeringApplied` event carries the text the user sent ({@link withSteeringText}).
   */
  async *track<E extends { readonly _tag: string }>(sessionId: string, handle: AsyncIterable<E> & { steer: SteerFn }): AsyncGenerator<E> {
    const detach = this.attach(sessionId, (text) => handle.steer(text));
    try {
      for await (const event of handle) yield withSteeringText(event, (id) => this.textOf(sessionId, id));
    } finally {
      detach();
    }
  }

  /** `true` while the session has a streamed turn that can take steering. */
  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Queue `text` onto the session's running turn; `no-live-run` when none is streaming. */
  steer(sessionId: string, text: string): SteeringReceipt {
    const fn = this.live.get(sessionId);
    if (fn === undefined) return { accepted: false, reason: "no-live-run" };
    const receipt = fn(text);
    if (receipt.accepted) {
      const byId = this.texts.get(sessionId) ?? new Map<string, string>();
      byId.set(receipt.id, text);
      const oldest = byId.keys().next();
      if (byId.size > MAX_TEXTS && !oldest.done) byId.delete(oldest.value);
      this.texts.set(sessionId, byId);
    }
    return receipt;
  }

  /** The text of an accepted message of the session's running turn, by its receipt id. */
  textOf(sessionId: string, id: string): string | undefined {
    return this.texts.get(sessionId)?.get(id);
  }
}
