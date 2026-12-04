import { get, writable } from "svelte/store";
import { CORTEX_SERVER_URL } from "../constants.js";
import { chipQueued, EMPTY_STEERING, followUpText, steerAnswerOf, steerOrPark, steeringAfter, type SteerAnswer, type SteerPorts, type SteeringSignal, type SteeringState } from "../chat-steering.js";
import { toast } from "./toast-store.js";

const STEER_TIMEOUT_MS = 5_000;

/** Send `text` to the session's running turn as a steering message; never throws. */
export async function requestSteer(sessionId: string, text: string): Promise<SteerAnswer> {
  try {
    const res = await fetch(`${CORTEX_SERVER_URL}/api/chat/sessions/${encodeURIComponent(sessionId)}/chat/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(STEER_TIMEOUT_MS),
    });
    return steerAnswerOf(res.status, await res.json().catch(() => ({})));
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
      const answer = await requestSteer(sessionId, text);
      if (answer.ok) set(sessionId, chipQueued(stateOf(sessionId), answer.id, text));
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
    /** Drop the session's chips (a turn whose stream closed without an end event); messages left over stay. */
    clearChips(sessionId: string): void {
      set(sessionId, { ...stateOf(sessionId), chips: [] });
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
  return followUpText(chatSteering.takeUnconsumed(sessionId), queued);
}
