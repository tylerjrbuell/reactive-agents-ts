/**
 * steering-queue.ts — the FIFO of steering messages one run holds.
 *
 * A steering message is user input queued onto a live run and applied by the
 * kernel at the next iteration boundary (`RunControllerLike.drainSteering`).
 * It is not guidance and not a chat turn. The queue is bounded: a message
 * that does not fit is rejected with a typed reason, never dropped silently.
 * Closing the queue at the run's end returns what the kernel never drained.
 */
import type { SteeringMessage, UnconsumedSteering } from "@reactive-agents/core";

/** Most messages a run's queue holds at once. */
export const MAX_STEERING_QUEUE = 8;
/** Longest accepted message, in characters. */
export const MAX_STEERING_CHARS = 4_000;

/** Why a steer was not accepted. */
export type SteeringRejection =
  /** The queue already holds {@link MAX_STEERING_QUEUE} messages. */
  | "queue-full"
  /** The text is longer than {@link MAX_STEERING_CHARS}. */
  | "too-long"
  /** The text is empty or whitespace. */
  | "empty"
  /** No live run has that id, or the run is stopping or already ended. */
  | "no-live-run";

/** What `steer` returns: the queued message's id, or why it was refused. */
export type SteeringReceipt =
  | { readonly accepted: true; readonly id: string }
  | { readonly accepted: false; readonly reason: SteeringRejection };

/** One run's steering queue. */
export class SteeringQueue {
  private _queue: SteeringMessage[] = [];
  private _closed = false;
  private readonly _listeners = new Set<(message: SteeringMessage) => void>();

  /** Queue `text` behind earlier messages. */
  steer(text: string): SteeringReceipt {
    if (this._closed) return { accepted: false, reason: "no-live-run" };
    if (text.trim().length === 0) return { accepted: false, reason: "empty" };
    if (text.length > MAX_STEERING_CHARS) return { accepted: false, reason: "too-long" };
    if (this._queue.length >= MAX_STEERING_QUEUE) return { accepted: false, reason: "queue-full" };
    const message: SteeringMessage = { id: crypto.randomUUID(), text, queuedAt: Date.now() };
    this._queue.push(message);
    for (const listener of [...this._listeners]) {
      try {
        listener(message);
      } catch {
        // An observer's bug must not lose the message.
      }
    }
    return { accepted: true, id: message.id };
  }

  /** Remove and return every queued message, oldest first. */
  drain(): readonly SteeringMessage[] {
    const out = this._queue;
    this._queue = [];
    return out;
  }

  /** Messages queued and not yet drained, oldest first (a copy). */
  pending(): readonly SteeringMessage[] {
    return [...this._queue];
  }

  /**
   * Stop accepting messages and return those never drained (`undefined` when
   * none). Called once the run's result is built.
   */
  close(): UnconsumedSteering | undefined {
    this._closed = true;
    const rest = this.drain();
    return rest.length > 0 ? rest : undefined;
  }

  /** Call `listener` with each message as it is accepted. Returns the unsubscribe. */
  onQueued(listener: (message: SteeringMessage) => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }
}
