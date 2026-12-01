/**
 * Loop numbering for the chat drawer's "Why it ended" card. The framework's
 * diagnosis numbers loops from 1 (`iter + 1`, server `run-cause.ts`); a chat
 * turn's trace rows (`chat-export.ts`) keep the tracer's 0-based `iter`. This
 * is the one place that shifts between them, so the card itself stays the one
 * component of the run view.
 */
import type { RunTraceView } from "./chat-export.js";
import { loopCallIds } from "./llm-call-inspection.js";

/** What the card needs to link a diagnosis to a chat turn's trace. */
export interface ChatCauseLoops {
  /** 1-based loops that have a trace row (the card's linkable steps). */
  readonly loops: ReadonlySet<number>;
  /** 1-based loops that have an LLM call to inspect. */
  readonly callLoops: ReadonlySet<number>;
  /** The call to open for a 1-based loop, when it has one. */
  readonly callOf: (loop: number) => number | undefined;
}

/** Loops of a turn's main run in the card's 1-based numbering; empty before the trace has loaded. */
export function chatCauseLoops(run: RunTraceView | undefined): ChatCauseLoops {
  if (!run) return { loops: new Set(), callLoops: new Set(), callOf: () => undefined };
  const calls = loopCallIds(run.timeline);
  return {
    loops: new Set(run.frames.filter((f) => f.kind !== "final").map((f) => f.iteration + 1)),
    callLoops: new Set([...calls.keys()].map((k) => k + 1)),
    callOf: (loop) => calls.get(loop - 1),
  };
}
