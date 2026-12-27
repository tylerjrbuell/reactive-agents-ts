/**
 * The pure rules of continuing an interrupted run (any chat or runs UI). The framework leaves
 * every run that did not complete resumable in its durable store (`RunRecord.resumable`, `stop`);
 * a UI only renders what it recorded and calls `resumeRun` through its host. The rules here are
 * input checks and the "is Continue offered" decision. No fetch, no DOM: the host owns requests.
 * Wording of why a run stopped: `run-stop.ts`; what each stop offers: `resume-offer.ts`.
 */
import type { DurableRunStatus, RunStopKind, StopWire } from "./run-stop.js";

/** One resumable run of a chat session, as a host lists it. */
export interface ResumableRunWire {
  /** The durable run id a resume takes. */
  readonly runId: string;
  readonly task: string;
  readonly updatedAt: number;
  /** The durable row status (`running` for a crash, `paused`, `stopped`, `failed`). */
  readonly status: DurableRunStatus;
  /** Why the run is not finished: the stop's kind, `crash` when nothing wrote a stop. */
  readonly kind: RunStopKind;
  /** What it had done and what was open; absent for a crash. */
  readonly stop?: StopWire;
}

/** The framework's default grant for one Continue (`DEFAULT_RESUME_ITERATIONS`); shown, and sent only when changed. */
export const DEFAULT_EXTRA_ITERATIONS = 10;
/** Most extra iterations one Continue may grant (the host's limit). */
export const MAX_EXTRA_ITERATIONS = 100;

/** The iteration grant a person typed, or why it is not usable. */
export type ParsedExtra = { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string };

/** Parse the "more iterations" field: empty means the default; otherwise a whole number from 1 to the limit. */
export function parseExtraIterations(text: string): ParsedExtra {
  const t = text.trim();
  if (t === "") return { ok: true, value: DEFAULT_EXTRA_ITERATIONS };
  const n = Number(t);
  if (!Number.isInteger(n) || n < 1 || n > MAX_EXTRA_ITERATIONS) {
    return { ok: false, error: `Use a whole number from 1 to ${MAX_EXTRA_ITERATIONS}.` };
  }
  return { ok: true, value: n };
}

/** What a Continue request carries. The default grant is left out so the framework's own default applies. */
export interface ContinueBody {
  readonly note?: string;
  readonly extraIterations?: number;
}

/** The request body for a note and an iteration field, or the input error to show. */
export function continueBody(note: string, extraText: string): { readonly ok: true; readonly body: ContinueBody } | { readonly ok: false; readonly error: string } {
  const extra = parseExtraIterations(extraText);
  if (!extra.ok) return extra;
  const n = note.trim();
  return {
    ok: true,
    body: {
      ...(n.length > 0 ? { note: n } : {}),
      ...(extra.value !== DEFAULT_EXTRA_ITERATIONS ? { extraIterations: extra.value } : {}),
    },
  };
}

/** The slice of a chat turn the Continue decision reads. */
export interface ContinueTurn {
  readonly role: "user" | "assistant";
  readonly streaming?: boolean;
  /** When the turn was stored (epoch ms); an assistant turn's is when its run ended. */
  readonly ts?: number;
  /** Set when the turn's run did not succeed; `ending` says how. */
  readonly runFailed?: {
    readonly ending?: "failed" | "partial" | "abstained" | "interrupted";
    readonly terminatedBy?: string | undefined;
    /** Who stopped it, when the person (or a dropped connection) did. */
    readonly interruptedBy?: string | undefined;
    /** `"pause"` when the person's stop was a Pause (absent for a Stop). */
    readonly userInterrupt?: string | undefined;
  } | undefined;
}

/**
 * The stop kind the Continue card words itself from. The person's own interrupt is what they asked for:
 * a turn they Paused reads "Paused by you" even when the stored run's stop kind says `user-stopped`
 * (the stream's abort can land after the pause and rewrite it); every other kind is the stored run's.
 */
export function continueKindOf(kind: RunStopKind, last: ContinueTurn | undefined): RunStopKind {
  const paused = last?.runFailed?.interruptedBy === "user" && last.runFailed.userInterrupt === "pause";
  return paused && kind === "user-stopped" ? "user-paused" : kind;
}

const USER_STOP_KINDS: ReadonlySet<RunStopKind> = new Set<RunStopKind>(["user-stopped", "user-paused"]);

/**
 * The stored runs that can belong to the latest reply: ones written after the previous
 * exchange ended (an older interrupted run of the same agent is not this reply's) and,
 * for a reply the person stopped, only runs the person stopped. The framework's store
 * has no link from a streamed turn to its run, so time and kind are what tie them.
 */
function runsOfLatestReply(turns: readonly ContinueTurn[], resumable: readonly ResumableRunWire[]): ResumableRunWire[] {
  const last = turns.at(-1);
  const floor = turns.slice(0, -1).reverse().find((t) => t.role === "assistant")?.ts;
  const byUser = last?.runFailed?.interruptedBy === "user";
  return resumable.filter((r) => (floor === undefined || r.updatedAt >= floor) && (!byUser || USER_STOP_KINDS.has(r.kind)));
}

/**
 * The run Continue is offered for: only when no turn is in flight, the latest
 * assistant turn is a run that failed or stopped part-way (not an abstention; a turn
 * the person stopped counts: the framework keeps it resumable) and the session has
 * a resumable run of that reply to continue (the newest, `runsOfLatestReply`). A streamed
 * turn carries no run stamp, so the stored run is what links them.
 */
export function continueTarget(
  turns: readonly ContinueTurn[],
  sending: boolean,
  resumable: readonly ResumableRunWire[],
): ResumableRunWire | undefined {
  if (sending || resumable.length === 0) return undefined;
  const last = turns.at(-1);
  if (last?.role !== "assistant" || last.streaming === true) return undefined;
  const ending = last.runFailed?.ending;
  if (last.runFailed === undefined || ending === "abstained") return undefined;
  return runsOfLatestReply(turns, resumable).sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

/** The slice of a turn's ending the one-card rule reads. */
export interface EndingStop {
  readonly ending?: string | undefined;
  readonly terminatedBy?: string | undefined;
  readonly error?: string | undefined;
  /** Who stopped it, when the person did. */
  readonly interruptedBy?: string | undefined;
}

const STOP_REASON: Readonly<Partial<Record<RunStopKind, RegExp>>> = {
  budget: /max[_ -]?iterations?|budget/i,
  loop: /^loop|loop[_ -]detected/i,
  timeout: /time[_ -]?out|timed out/i,
};

/**
 * One card per stop: the Continue card (stop kind chip, what was done, Continue/Retry/Adjust)
 * is the single canonical card when it is offered for a turn that failed or stopped part-way
 * for the SAME reason, so the generic "Run error" note under the reply is dropped (avoiding
 * duplicate stacked Retry cards). A stop for a different named reason keeps its note.
 * The turn's header badge always stays.
 */
export function endingSupersededByContinue(outcome: EndingStop, offered: RunStopKind | undefined): boolean {
  if (offered === undefined) return false;
  // The person's own Stop / Pause: the Continue card already says "Stopped by you" / "Paused by you".
  if (offered === "user-stopped" || offered === "user-paused") {
    return outcome.interruptedBy === "user" && (outcome.ending === "partial" || outcome.ending === "interrupted");
  }
  if (outcome.ending !== "failed" && outcome.ending !== "partial") return false;
  const reasonText = outcome.terminatedBy ?? outcome.error ?? "";
  // Error / crash stop: supersede generic failed notes unless the outcome clearly names a
  // different specific stop kind (budget, loop, timeout) so there is never a duplicate Retry card.
  if (offered === "error" || offered === "crash") {
    if (outcome.ending !== "failed") return false;
    const isOtherNamedStop =
      STOP_REASON.budget!.test(reasonText) ||
      STOP_REASON.loop!.test(reasonText) ||
      STOP_REASON.timeout!.test(reasonText);
    return !isOtherNamedStop;
  }
  const same = STOP_REASON[offered];
  if (same === undefined) return false;
  return same.test(reasonText);
}
