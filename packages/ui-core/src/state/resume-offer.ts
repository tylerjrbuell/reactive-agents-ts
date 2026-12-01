/**
 * What an interrupted run offers, by why it stopped (any chat or runs UI). One pure
 * mapping so the stop card, the turn's status chip and the composer use the same words:
 *
 * - Paused by you: **Resume** only. Nothing failed, so no step count and no failure framing.
 * - Stopped by you: **Continue** (the same run, from its saved place) and **Retry** (run the turn again).
 * - An error, loop guard, budget or timeout: **Retry**; Continue with a note and extra
 *   iterations is an advanced option behind **Adjust**, with a plain reason.
 * - A crash (the app or the machine stopped): **Resume** from the saved place, with Retry beside it.
 *
 * Both Resume and Continue call the framework's `resumeRun` on the same durable run
 * (`resume-rules.ts`); Retry re-sends the turn. There is no second resume mechanism.
 * Rendering: `ContinueStopped` in `@reactive-agents/svelte/components`.
 */
import type { RunStopKind } from "./run-stop.js";

/** `resume` and `continue` resume the same run; `retry` runs the turn again. */
export type ResumeActionId = "resume" | "continue" | "retry";

/** Icon ids an offer uses; the UI resolves them through its icon registry (never a UI-specific type). */
export type ResumeIconId = "play" | "retry";

/** One button of the offer. */
export interface ResumeAction {
  readonly id: ResumeActionId;
  readonly label: string;
  readonly icon: ResumeIconId;
}

/** The advanced path: a note for the agent and extra iterations, behind a disclosure. */
export interface ResumeAdjust {
  /** Why adjusting can help, in plain words. */
  readonly reason: string;
  /** The submit button inside the disclosure. */
  readonly continueLabel: string;
}

/** The view model of one stop card. */
export interface ResumeOffer {
  readonly primary: ResumeAction;
  readonly secondary: readonly ResumeAction[];
  /** Absent when the offer has no note field or iteration count. */
  readonly adjust?: ResumeAdjust;
  /** Status line while the run is picked up again. */
  readonly busy: string;
}

const RESUME: ResumeAction = { id: "resume", label: "Resume", icon: "play" };
const CONTINUE: ResumeAction = { id: "continue", label: "Continue", icon: "play" };
const RETRY: ResumeAction = { id: "retry", label: "Retry", icon: "retry" };

const ADJUST_REASON: Readonly<Partial<Record<RunStopKind, string>>> = {
  budget: "The run used all the iterations it was given. Continue lets the same run take more, and a note can steer it.",
  loop: "The agent repeated itself. More iterations rarely help here; add a note to steer it, then Continue the same run.",
  timeout: "The run ran out of time. Continue picks the same run up from its saved place; a note can steer it.",
  error: "Continue picks the same run up from its saved place. Add a note to steer it, or more iterations if it hit a limit.",
};

/**
 * The actions a stopped run offers. `canRetry`: the host can run the turn again (chat can;
 * the Runs list cannot). Without Retry the same-run action leads, so the card is never empty.
 */
export function resumeOfferOf(kind: RunStopKind, opts: { readonly canRetry: boolean }): ResumeOffer {
  const retry = opts.canRetry ? [RETRY] : [];
  switch (kind) {
    case "user-paused":
      return { primary: RESUME, secondary: [], busy: "Resuming the run…" };
    case "crash":
      return { primary: RESUME, secondary: retry, busy: "Resuming the run…" };
    case "user-stopped":
      return { primary: CONTINUE, secondary: retry, busy: "Continuing the run…" };
    default: {
      const adjust: ResumeAdjust = { reason: ADJUST_REASON[kind] ?? "Continue picks the same run up from its saved place.", continueLabel: "Continue" };
      return opts.canRetry
        ? { primary: RETRY, secondary: [], adjust, busy: "Continuing the run…" }
        : { primary: CONTINUE, secondary: [], adjust, busy: "Continuing the run…" };
    }
  }
}

const RESUME_PHRASES: ReadonlySet<string> = new Set([
  "continue",
  "resume",
  "please continue",
  "please resume",
  "continue please",
  "resume please",
  "go on",
  "keep going",
  "carry on",
  "proceed",
]);

/** Whether typed text is only a request to pick the stopped run up again (a few phrases; anything longer is a real message). */
export function isResumeIntent(text: string): boolean {
  const t = text.toLowerCase().replace(/[.!?\s]+$/g, "").replace(/\s+/g, " ").trim();
  return RESUME_PHRASES.has(t);
}
