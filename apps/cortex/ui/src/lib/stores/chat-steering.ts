import { get, writable } from "svelte/store";
import { createSteer } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "../constants.js";
import {
  chipQueued,
  clearQueuedMessages,
  EMPTY_STEERING,
  enqueueTurnMessage,
  followUpPlan,
  markQueuedSteering,
  promoteUnconsumedToQueue,
  removeQueuedMessage,
  steerAnswerOf,
  steerOrPark,
  steerQueuedItem,
  steeringAfter,
  takeNextQueued,
  type QueuedTurnItem,
  type SteerAnswer,
  type SteerPorts,
  type SteeringSignal,
  type SteeringState,
} from "../chat-steering.js";
import { toast } from "./toast-store.js";

const STEER_TIMEOUT_MS = 5_000;

/** Extended steering response capturing wake-continuation routing when background work is active. */
export type LiveSteerAnswer =
  | {
      readonly ok: true;
      readonly id: string;
      readonly mode?: "live" | "wake-continuation";
      readonly routedAsContinuation?: boolean;
      readonly started?: boolean;
    }
  | { readonly ok: false; readonly reason: "no-live-run" | "queue-full" | "too-long" | "empty" | "unreachable"; readonly message: string };

/** Send `text` to the session's running turn as a steering message; never throws. */
export async function requestSteer(sessionId: string, text: string, runId?: string): Promise<SteerAnswer> {
  // ui-core's `createSteer` owns the request and the reading of its answer (network error, 5xx and a
  // non-JSON reply are `unreachable`). It posts `{ text, runId }`: the run the page is following, so a
  // request that raced a turn boundary names the turn that ended and the server refuses it.
  const steer = createSteer(
    {
      steerUrl: `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat/steer`,
      fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(STEER_TIMEOUT_MS) }),
    },
    () => runId,
  );
  return steerAnswerOf(await steer(text));
}

/**
 * Post directly to `POST /api/chat/sessions/:id/chat/steer` and preserve optional
 * `mode: "wake-continuation"` / `routedAsContinuation` metadata when steering a settled
 * session with active background workers or background processes.
 */
export async function requestLiveSteer(
  sessionId: string,
  text: string,
  runId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveSteerAnswer> {
  try {
    const res = await fetchImpl(
      `${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat/steer`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(runId ? { text, runId } : { text }),
        signal: AbortSignal.timeout(STEER_TIMEOUT_MS),
      },
    );
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && body && body.accepted === true && typeof body.id === "string") {
      return {
        ok: true,
        id: body.id,
        ...(body.mode === "live" || body.mode === "wake-continuation" ? { mode: body.mode } : {}),
        ...(body.routedAsContinuation === true ? { routedAsContinuation: true } : {}),
        ...(typeof body.started === "boolean" ? { started: body.started } : {}),
      };
    }
    const reason =
      body &&
      (body.reason === "no-live-run" ||
        body.reason === "queue-full" ||
        body.reason === "too-long" ||
        body.reason === "empty")
        ? body.reason
        : "unreachable";
    const message =
      body && typeof body.error === "string" && body.error.trim()
        ? body.error
        : steerAnswerOf({ accepted: false, reason }).ok
          ? "The server did not answer"
          : (steerAnswerOf({ accepted: false, reason }) as { message: string }).message;
    return { ok: false, reason, message };
  } catch {
    return { ok: false, reason: "unreachable", message: "The server did not answer" };
  }
}

/** Steering state per chat session (chips of the running turn, messages the turn left unapplied). */
function createChatSteering() {
  const bySession = writable<Readonly<Record<string, SteeringState>>>({});
  const stateOf = (sessionId: string): SteeringState => get(bySession)[sessionId] ?? EMPTY_STEERING;
  const set = (sessionId: string, next: SteeringState): void => bySession.update((all) => ({ ...all, [sessionId]: next }));

  return {
    /** Steering state by session id, for the chips under the composer. */
    subscribe: bySession.subscribe,
    /** Send `text` to the running turn; a refused message leaves no chip. */
    async steer(sessionId: string, text: string): Promise<SteerAnswer> {
      const before = stateOf(sessionId);
      const sentDuring = before.ended;
      const answer = await requestSteer(sessionId, text, before.runId);
      if (answer.ok) set(sessionId, chipQueued(stateOf(sessionId), answer.id, text, sentDuring));
      return answer;
    },
    /** Send `text` via `/chat/steer` supporting both live runs and settled-turn wake-continuation. */
    async steerLive(sessionId: string, text: string, opts?: { readonly allowWake?: boolean }): Promise<LiveSteerAnswer> {
      const before = stateOf(sessionId);
      const sentDuring = before.ended;
      const runId = opts?.allowWake ? undefined : before.runId;
      const answer = await requestLiveSteer(sessionId, text, runId);
      if (answer.ok && answer.mode !== "wake-continuation") {
        set(sessionId, chipQueued(stateOf(sessionId), answer.id, text, sentDuring));
      }
      return answer;
    },
    /** Record a queued steering chip produced outside `/chat/steer` (e.g. worker drill-in `/workers/:id/steer`). */
    recordQueuedChip(sessionId: string, id: string, text: string): void {
      const before = stateOf(sessionId);
      set(sessionId, chipQueued(before, id, text, before.ended));
    },
    /** A stream event said something about steering (`steeringSignalOf`). */
    signal(sessionId: string, signal: SteeringSignal): void {
      set(sessionId, steeringAfter(stateOf(sessionId), signal));
    },
    /** The messages the finished turn did not apply, oldest first; read once (they are cleared). */
    takeUnconsumed(sessionId: string): readonly string[] {
      const state = stateOf(sessionId);
      if (state.unconsumed.length === 0) return [];
      set(sessionId, { ...state, unconsumed: [] });
      return state.unconsumed;
    },
    /** Put unapplied messages back for the next turn (they were taken but a slash command goes first). */
    keepUnconsumed(sessionId: string, texts: readonly string[]): void {
      const state = stateOf(sessionId);
      set(sessionId, { ...state, unconsumed: [...texts, ...state.unconsumed] });
    },
    /** Drop the session's chips (a turn whose stream closed without an end event); queued and leftover messages stay. */
    clearChips(sessionId: string): void {
      const { runId: _runId, ...state } = stateOf(sessionId);
      set(sessionId, { ...state, chips: [], ended: state.ended + 1 });
    },
    /** Queue a message to send automatically on the next available turn (default mid-run submit). */
    enqueue(sessionId: string, text: string, opts?: { readonly steerable?: boolean }): void {
      set(sessionId, enqueueTurnMessage(stateOf(sessionId), text, opts));
    },
    /** Remove a single queued message by id. */
    removeQueued(sessionId: string, id: string): void {
      set(sessionId, removeQueuedMessage(stateOf(sessionId), id));
    },
    /** Remove all queued messages for a session. */
    clearQueued(sessionId: string): void {
      set(sessionId, clearQueuedMessages(stateOf(sessionId)));
    },
    /** Mark one queued message as steering in flight (or restore it on refusal). */
    setQueuedSteering(sessionId: string, id: string, steering: boolean): void {
      set(sessionId, markQueuedSteering(stateOf(sessionId), id, steering));
    },
    /** Pop the next message to send automatically when a turn completes normally. */
    takeNext(sessionId: string): QueuedTurnItem | null {
      const result = takeNextQueued(stateOf(sessionId));
      set(sessionId, result.state);
      return result.next;
    },
    /** Surface any unapplied steering messages into the visible queue when auto-send is paused. */
    promoteUnconsumed(sessionId: string): void {
      set(sessionId, promoteUnconsumedToQueue(stateOf(sessionId)));
    },
  };
}

export const chatSteering = createChatSteering();

/**
 * Click "Steer" on a queued message card row: injects the message immediately into the running turn,
 * removing it from the next-turn queue once accepted. Refusals keep the item queued and show a toast.
 */
export function steerQueuedMessage(
  sessionId: string,
  item: QueuedTurnItem,
  opts: { readonly prompt?: string; readonly onNoLiveRun?: (item: QueuedTurnItem) => void } = {},
): Promise<SteerAnswer | null> {
  return steerQueuedItem(
    item,
    {
      steer: (t) => chatSteering.steer(sessionId, t),
      setSteering: (id, v) => chatSteering.setQueuedSteering(sessionId, id, v),
      remove: (id) => chatSteering.removeQueued(sessionId, id),
      refuse: (message) => toast.error("The running turn did not take that", message),
      ...(opts.onNoLiveRun ? { onNoLiveRun: opts.onNoLiveRun } : {}),
    },
    opts.prompt ?? item.text,
  );
}

/**
 * Enter on a plain message while the session's turn runs (`steerOrPark`): the server steers the turn,
 * a refusal shows as a toast, and the panel supplies where parked or restored text goes.
 */
export function steerMessage(sessionId: string, text: string, ports: Pick<SteerPorts, "park" | "restore">): Promise<void> {
  return steerOrPark(text, {
    ...ports,
    steer: (t) => chatSteering.steer(sessionId, t),
    refuse: (message) => toast.error("The running turn did not take that", message),
  });
}

/** The next turn's text once the session's turn ended: its unapplied steering messages, then `queued` (`followUpText`). */
export function followUpFor(sessionId: string, queued: string | null): string | null {
  const plan = followUpPlan(chatSteering.takeUnconsumed(sessionId), queued);
  if (plan.keep.length > 0) chatSteering.keepUnconsumed(sessionId, plan.keep); // behind a slash command: they go out after it
  return plan.send;
}
