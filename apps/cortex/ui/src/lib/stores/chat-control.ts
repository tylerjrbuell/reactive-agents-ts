/**
 * The chat turn's live run control: what the framework's `RunControlApplied` stream event does to the
 * Stop / Pause pending state, and the latency it carries.
 *
 * `chat-interrupt.ts` holds "Stopping…" / "Pausing…" until the turn's stream ends. The framework now says
 * when the run honoured the control (`RunControlApplied { kind, requestedAt, appliedAt, latencyMs }`, always
 * before the stream's terminal event), so the pending state ends on that event and shows the real latency
 * ("Stopped in 230 ms"). A stream that never carries the event ends it the old way (the stream closing).
 *
 * The wire reading is the desk run view's (`run-control-events.ts` `controlFactsOf` / `appliedOf` /
 * `appliedNote`); this module only maps those facts onto the chat's phase store. A Terminate is a repeat
 * Stop (`requestTurnStopAnswer` again): the server aborts the turn at once, cutting a running tool too.
 */
import { get, writable, type Readable } from "svelte/store";
import type { RunControlApplied, RunControlRequested } from "@reactive-agents/ui-core";
import { appliedNote, appliedOf, controlFactsOf, type AppliedControl } from "../run-control-events.js";
import type { RunControlEventFacts } from "../run-control-state.js";
import { CONTROL_NOTE_AFTER_MS } from "../run-control-state.js";
import { interruptPhase, releaseHeldInterrupt, type InterruptPhase } from "./chat-interrupt.js";

/** How long "Stopped in 230 ms" stays beside the composer. */
export const APPLIED_NOTE_MS = 6_000;

const applied = writable<AppliedControl | null>(null);
let clearTimer: ReturnType<typeof setTimeout> | undefined;

/** The last control the run honoured on the chat turn, with its latency; clears itself, and on the next Stop / Pause. */
export const chatApplied: Readable<AppliedControl | null> = { subscribe: applied.subscribe };

let lastPhase: InterruptPhase = "idle";
interruptPhase.subscribe((p) => {
  if (lastPhase === "idle" && p !== "idle") clearApplied();
  lastPhase = p;
});

function clearApplied(): void {
  if (clearTimer !== undefined) clearTimeout(clearTimer);
  clearTimer = undefined;
  applied.set(null);
}

/** Whether an Applied of `kind` answers the pending `phase` (a Terminate answers either; a Stop does not answer a Pause). */
export function answersPhase(phase: InterruptPhase, kind: AppliedControl["kind"]): boolean {
  if (phase === "idle") return false;
  return kind === "terminate" || (phase === "stopping" ? kind === "stop" : kind === "pause");
}

/**
 * One framework control fact on the chat stream. Applied ends the pending phase (released at once, not
 * with the stream) and records the latency; Requested changes nothing (the press already shows pending).
 */
export function onChatControlEvent(ev: RunControlEventFacts): void {
  const done = appliedOf(ev);
  if (done === null) return;
  applied.set(done);
  if (clearTimer !== undefined) clearTimeout(clearTimer);
  clearTimer = setTimeout(clearApplied, APPLIED_NOTE_MS);
  if (answersPhase(get(interruptPhase), done.kind)) releaseHeldInterrupt();
}

/** A typed run-control stream event as a control fact (the desk's `controlFactsOf` mapping), or `null` for an unknown verb. */
export function controlFactsOfStreamEvent(event: RunControlRequested | RunControlApplied): RunControlEventFacts | null {
  return controlFactsOf(event._tag, { ...event });
}

/** The text beside the pending Stop / Pause, or `null` before the wait is worth explaining. */
export function chatPendingNote(phase: InterruptPhase, elapsedMs: number, toolRunning: boolean): string | null {
  if (phase === "idle" || elapsedMs < CONTROL_NOTE_AFTER_MS || !toolRunning) return null;
  const verb = phase === "pausing" ? "pause" : "stop";
  return `Waiting for the running tool to finish before it can ${verb}. Terminate cuts it now.`;
}

/** Whether Terminate is offered: a Stop / Pause is pending and a tool is running (a model call is cut at once, so only a tool makes it wait). */
export const canTerminate = (phase: InterruptPhase, toolRunning: boolean): boolean => phase !== "idle" && toolRunning;

/** The wording for the applied control, e.g. "Stopped in 230 ms". */
export const chatAppliedNote = (a: AppliedControl): string => appliedNote(a);

/** Whether any call of the latest turn is still running (`ChatToolCall.status`). */
export const hasRunningTool = (turns: readonly { readonly toolCalls?: readonly { readonly status: string }[] }[]): boolean =>
  turns[turns.length - 1]?.toolCalls?.some((c) => c.status === "running") === true;
