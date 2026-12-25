/**
 * Pause or stop a chat session's running durable turn: the session's cached agent
 * (never built here: a session with no live agent has nothing running) is asked
 * through `run-interrupt.ts` (`agent.pauseRun` / `agent.stopRun`), which ends the
 * run at its next step with a saved place to continue from. The reply of that turn
 * is then a failed, resumable one: `chat-resume.ts` lists it and Continue resumes it.
 */
import { Effect } from "effect";
import { STOP_SETTLE_MS } from "./chat-turn-stop.js";
import { interruptLiveRun, settledWithin, type InterruptableAgent, type InterruptKind, type InterruptOutcome } from "./run-interrupt.js";

/** What chat pause / stop need from the chat session service (injected). */
export interface ChatRunControlHost {
  /** The session's cached agent, or `undefined` when none is live (nothing is running). */
  liveAgentOf(sessionId: string): InterruptableAgent | undefined;
}

export class ChatRunControl {
  /** Sessions whose Stop / Pause is still waiting on the framework to end the run (a repeat request ends the turn at once). */
  private readonly asked = new Set<string>();

  constructor(private readonly host: ChatRunControlHost) {}

  /** `true` while a Stop / Pause of the session's durable run is waiting for its next step. */
  isAsked(sessionId: string): boolean {
    return this.asked.has(sessionId);
  }

  /** Record that the session's interrupt is waiting; returns the function that clears it. */
  markAsked(sessionId: string): () => void {
    this.asked.add(sessionId);
    return () => void this.asked.delete(sessionId);
  }

  /** Ids of the durable runs live in the session's agent now (`agent.activeRunIds()`); empty when none. */
  liveRunIds(sessionId: string): readonly string[] {
    return this.host.liveAgentOf(sessionId)?.activeRunIds() ?? [];
  }

  /**
   * Pause or stop the session's running durable turn. `not-live` when the session has no
   * live agent or its run is not durable (the caller then falls back to aborting the turn).
   */
  async interrupt(sessionId: string, kind: InterruptKind, graceMs?: number): Promise<InterruptOutcome> {
    const agent = this.host.liveAgentOf(sessionId);
    return agent === undefined ? "not-live" : interruptLiveRun(agent, kind, graceMs);
  }
}

/** What {@link interruptChatTurn} needs from the chat session service. */
export interface ChatTurnInterruptPorts {
  readonly resume: { readonly control: ChatRunControl };
  /** Abort the session's streamed turn as the user (`false` when none is in flight); `kind` makes the thread read paused or stopped. */
  stopTurn(sessionId: string, kind?: InterruptKind): boolean;
}

/**
 * End the turn a session is running before its agent is disposed (chat deleted, server
 * shutdown), and wait, bounded, for it to let go. Disposing alone does not end a run that waits
 * for a person: the turn hung forever. A streamed turn is aborted; an approved or continued run
 * has no stream of its own to abort, so the framework stops it. `turn` settles when the turn
 * released the session. Work that is neither (a compaction) is left to finish on its own.
 */
export async function endTurnBeforeDispose(
  svc: { readonly resume: ChatTurnInterruptPorts["resume"]; readonly turnStops: { abandon(sessionId: string): boolean } },
  sessionId: string,
  turn: Promise<void>,
): Promise<void> {
  const ending = svc.turnStops.abandon(sessionId) || (await svc.resume.control.interrupt(sessionId, "stop")) !== "not-live";
  if (ending) await Effect.runPromise(settledWithin(turn, STOP_SETTLE_MS));
}

/** What Pause / Stop answers: whether a turn was ended and how the run's end was saved. */
export interface ChatInterruptAnswer {
  /** A turn was running and is now ended. */
  readonly stopped: boolean;
  /** The durable run ended with a saved place to continue from. */
  readonly persisted: boolean;
  readonly outcome: InterruptOutcome;
}

/**
 * The chat Stop / Pause: the framework ends the durable run first (a saved place to
 * continue from, `pauseRun` / `stopRun`), then the streamed turn is aborted as the user
 * so the thread reads "stopped by you" (or "paused by you" for a Pause) at once. A session whose run is not durable only
 * gets the abort (what Stop did before).
 */
export async function interruptChatTurn(
  svc: ChatTurnInterruptPorts,
  sessionId: string,
  kind: InterruptKind,
): Promise<ChatInterruptAnswer> {
  const outcome = await svc.resume.control.interrupt(sessionId, kind);
  // A Pause that saved nothing (the run is not durable) is a Stop: the thread must not say "paused".
  const aborted = svc.stopTurn(sessionId, kind === "pause" && outcome === "not-live" ? "stop" : kind);
  return { stopped: aborted || outcome !== "not-live", persisted: outcome === "persisted", outcome };
}

/** What the HTTP Stop / Pause answers at once (see `run-control-ack.ts`); the turn's end arrives as its stream closing. */
export interface ChatInterruptAck {
  readonly ok: true;
  readonly sessionId: string;
  readonly kind: InterruptKind;
  /** A turn was running (or its durable run is ending) and the request took effect. */
  readonly accepted: boolean;
  /** Same meaning as `accepted` (what the answer always called it). */
  readonly stopped: boolean;
  /** `pending`: a durable run is ending at its next step, then the turn ends; `not-live`: the turn was ended right away. */
  readonly outcome: InterruptOutcome;
  /** Never known at the ack: Continue is offered once the stream ends. */
  readonly persisted: false;
  readonly requestedAt: number;
}

/**
 * The chat Stop / Pause the HTTP routes answer: returns at once, never after waiting on the run.
 * - No live durable run, or a repeat request while one is waiting: the turn is aborted now.
 * - A live durable run: the framework is asked in the background (`interruptChatTurn`: it ends at its
 *   next step with a saved place to continue from, then the turn is aborted, or aborted after the grace window).
 * An edit or send right after settles the aborted turn itself (`ChatTurnStops.settleIfStopping`).
 */
export function requestChatInterrupt(
  svc: ChatTurnInterruptPorts,
  sessionId: string,
  kind: InterruptKind,
  requestedAt: number = Date.now(),
): ChatInterruptAck {
  const control = svc.resume.control;
  const live = control.liveRunIds(sessionId).length > 0;
  const again = control.isAsked(sessionId);
  if (!live || again) {
    // A Pause that saves nothing, or a second press, is a Stop: the thread must not say "paused".
    const aborted = svc.stopTurn(sessionId, kind === "pause" && (!live || again) ? "stop" : kind);
    return { ok: true, sessionId, kind, accepted: aborted || again, stopped: aborted || again, outcome: again ? "pending" : "not-live", persisted: false, requestedAt };
  }
  const clear = control.markAsked(sessionId);
  void interruptChatTurn(svc, sessionId, kind).then(clear, clear);
  return { ok: true, sessionId, kind, accepted: true, stopped: true, outcome: "pending", persisted: false, requestedAt };
}

/** What the HTTP Stop / Pause answers: the interrupt plus whether the turn had fully let go of the session. */
export interface ChatInterruptSettledAnswer extends ChatInterruptAnswer {
  /**
   * The aborted turn released the session (an edit or send is accepted now). `false` when it was
   * still winding down after the bounded wait: the client keeps its "Stopping" state and retries.
   */
  readonly settled: boolean;
}

/** What {@link interruptChatTurnSettled} needs on top of {@link ChatTurnInterruptPorts}. */
export interface ChatTurnSettlePorts extends ChatTurnInterruptPorts {
  readonly turnStops: { settleIfStopping(sessionId: string, timeoutMs?: number): Promise<boolean> };
}

/**
 * The Stop / Pause the HTTP routes answer: {@link interruptChatTurn}, then a bounded wait for the
 * aborted turn to release the session, so the response means "the session accepts edits again".
 * Kept apart from `interruptChatTurn` because an in-stream caller must not wait on the stream it is draining.
 */
export async function interruptChatTurnSettled(
  svc: ChatTurnSettlePorts,
  sessionId: string,
  kind: InterruptKind,
  timeoutMs?: number,
): Promise<ChatInterruptSettledAnswer> {
  const answer = await interruptChatTurn(svc, sessionId, kind);
  return { ...answer, settled: await svc.turnStops.settleIfStopping(sessionId, timeoutMs) };
}
