/**
 * What the chat Stop / Pause buttons show while the server winds the turn down.
 *
 * The server acknowledges Stop / Pause at once, but a durable run only ends at its next step
 * (`pending`), which can take seconds (a model call that notices late). The button says
 * "Stopping…" / "Pausing…" from the press until the turn's stream has ended (`releaseHeldInterrupt`),
 * and a second press must not fire a second request. Edit / rewind wait for the phase to clear
 * (`whenInterruptIdle`), and a busy answer that still slips through reads as a plain sentence.
 */
import { get, writable } from "svelte/store";
import { toast } from "./toast-store.js";

/** `idle`, or the interrupt the person asked for that the server has not confirmed yet. */
export type InterruptPhase = "idle" | "stopping" | "pausing";

/** The in-progress interrupt (read by the composer to draw the pending buttons). */
export const interruptPhase = writable<InterruptPhase>("idle");

/**
 * Enter `phase`. Returns the function that leaves it, or `null` when an interrupt is already
 * pending (the press is a double-submit and is dropped).
 */
export function beginInterrupt(phase: Exclude<InterruptPhase, "idle">): (() => void) | null {
  if (get(interruptPhase) !== "idle") return null;
  interruptPhase.set(phase);
  return () => interruptPhase.set("idle");
}

/** Resolve once no interrupt is pending, or after `maxMs` (never blocks an edit longer than the server's own bound). */
export function whenInterruptIdle(maxMs = 10_000): Promise<void> {
  if (get(interruptPhase) === "idle") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let off: (() => void) | undefined;
    const timer = setTimeout(() => finish(), maxMs);
    const finish = (): void => {
      clearTimeout(timer);
      off?.();
      resolve();
    };
    off = interruptPhase.subscribe((p) => {
      if (p === "idle") finish();
    });
  });
}

/** The toast when the server did not accept a Stop / Pause (the request failed or timed out): the reply is still running, nothing changed. */
export function notAcceptedNotice(kind: "stop" | "pause"): { readonly title: string; readonly detail: string } {
  return {
    title: kind === "stop" ? "Could not stop the reply" : "Could not pause the reply",
    detail: "The server did not answer. The reply is still running: try again.",
  };
}

/** What a Stop / Pause request answers for the pending state: `pending` = a durable run is ending and the stream closing will say when. */
export type InterruptRequestAnswer = { readonly ok: true; readonly pending: boolean } | { readonly ok: false };

/** How long a pending Stop / Pause may hold the phase waiting for the stream to close (the server's grace window plus margin). */
export const HELD_INTERRUPT_MAX_MS = 12_000;

let held: { readonly leave: () => void; readonly landed: () => void; readonly timer: ReturnType<typeof setTimeout> } | null = null;

/** The turn's stream has ended: leave a held Stop / Pause phase and run its `landed` callback (no-op when none is held). */
export function releaseHeldInterrupt(): void {
  const h = held;
  held = null;
  if (h === null) return;
  clearTimeout(h.timer);
  h.leave();
  h.landed();
}

/**
 * Run a Stop / Pause request under the pending phase: "Stopping…" / "Pausing…" from the press (before the request
 * leaves), a second press while pending is dropped (`undefined`), and a request the server did not accept clears the
 * phase with a plain notice (the reply is unchanged). An accepted request whose answer is `pending` keeps the phase
 * until the turn's stream ends (`releaseHeldInterrupt`, or the bound); `landed` then runs with the answer. Returns the
 * answer for the caller's own toast.
 */
export async function interruptTurn<A extends InterruptRequestAnswer>(
  phase: Exclude<InterruptPhase, "idle">,
  request: () => Promise<A>,
  landed?: (answer: A) => void,
): Promise<A | undefined> {
  const leave = beginInterrupt(phase);
  if (leave === null) return undefined;
  let holding = false;
  try {
    const answer = await request();
    if (!answer.ok) {
      const n = notAcceptedNotice(phase === "stopping" ? "stop" : "pause");
      toast.warning(n.title, n.detail);
    } else if (answer.pending) {
      holding = true;
      held = { leave, landed: () => landed?.(answer), timer: setTimeout(releaseHeldInterrupt, HELD_INTERRUPT_MAX_MS) };
    }
    return answer;
  } finally {
    if (!holding) leave();
  }
}

const BUSY =/is busy: a turn is already in flight/;

/** A server busy sentence ("Chat session X is busy: a turn is already in flight") as words a person can act on; other messages pass through. */
export function friendlyChatError(message: string): string {
  return BUSY.test(message) ? "The previous reply is still stopping. Try again in a moment." : message;
}
