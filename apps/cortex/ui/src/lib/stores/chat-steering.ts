import { get, writable } from "svelte/store";
import { createSteer } from "@reactive-agents/ui-core";
import { CORTEX_SERVER_URL } from "../constants.js";
import { chipQueued, EMPTY_STEERING, followUpPlan, steerAnswerOf, steerOrPark, steeringAfter, type SteerAnswer, type SteerPorts, type SteeringSignal, type SteeringState } from "../chat-steering.js";
import { toast } from "./toast-store.js";

const STEER_TIMEOUT_MS = 5_000;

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
    /** Drop the session's chips (a turn whose stream closed without an end event); messages left over stay. */
    clearChips(sessionId: string): void {
      const { runId: _runId, ...state } = stateOf(sessionId);
      set(sessionId, { ...state, chips: [], ended: state.ended + 1 });
    },
  };
}

export const chatSteering = createChatSteering();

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
