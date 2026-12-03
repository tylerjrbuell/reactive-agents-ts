/**
 * How a chat turn or desk run ended, for display. The framework never writes
 * harness text into `output`: a failed or abstained run completes with
 * `output: ""` and its cause on `error`, a partial run ships the model's draft
 * plus an `Unfinished:` list, and a run whose answer is a file can succeed with
 * empty output (its files are on `receipt.deliverables`). ui-core's
 * `turnOutcomeOf` classifies those fields; this module adapts its result to
 * Cortex's turn shape and to the labels the views render.
 */
import {
  causeLineOf,
  splitUnfinished,
  turnOutcomeOf,
  USER_STOP_CRITERION,
  type InterruptedBy,
  type TurnDeliverable,
  type TurnOutcome,
  type UserInterrupt,
} from "@reactive-agents/ui-core";
import { runErrorLine } from "./run-error.js";
import type { IconName } from "./icons.js";

/**
 * A turn whose run did not succeed: failed, partial (a draft with unfinished
 * items), abstained, or interrupted (stopped by the user or a dropped connection
 * before the run completed).
 */
export interface TurnRunEnding {
  /** Absent on turns stored before 2026-11-10: read as `failed`. */
  readonly ending?: "failed" | "partial" | "abstained" | "interrupted";
  readonly terminatedBy?: string;
  /** The run's cause (`StreamCompleted.error`, or the server's stored outcome). */
  readonly error?: string;
  readonly abstention?: { readonly reason: string; readonly missing?: readonly string[] };
  readonly unfinished?: readonly string[];
  /** Interrupted turns, and a partial the user stopped (`"user"`): who stopped it. */
  readonly interruptedBy?: InterruptedBy;
  /** `"pause"` when the user's stop was a Pause (words read "paused by you"); absent for a Stop. */
  readonly userInterrupt?: UserInterrupt;
}

/**
 * The ending of a turn that failed before any stream content (the request was
 * refused or the network failed): failed, with the cause line minus its error
 * class tag (`TypeError: Failed to fetch` → `Failed to fetch`).
 */
export function failedBeforeStream(cause: unknown): TurnRunEnding {
  const error = causeLineOf(cause);
  return { ending: "failed", ...(error ? { error } : {}) };
}

/** Ending of a `StreamCancelled` (its `reason` is who stopped it: `user`, `user-paused` or `disconnect`). */
export function cancelledEnding(reason: string): TurnRunEnding {
  return runEndingOf(turnOutcomeOf({ interrupted: reason === "user" || reason === "user-paused" || reason === "disconnect" ? reason : true }));
}

/** What a finished `StreamCompleted` tells a chat turn: how it ended (when not success) and the files it produced. */
export interface CompletionEnding {
  readonly runFailed?: TurnRunEnding;
  readonly deliverables?: readonly TurnDeliverable[];
  /** The run's receipt as the event carried it; absent on a paused completion and when the event has none. */
  readonly receipt?: Record<string, unknown>;
}

const NOT_SUCCESS = new Set(["failed", "partial", "abstained", "interrupted"]);

/** The receipt of a terminal completion: a paused run (`status` `awaiting-*`) has none. */
function receiptOf(event: { readonly status?: unknown; readonly receipt?: unknown }): Record<string, unknown> | undefined {
  if (event.status === "awaiting-approval" || event.status === "awaiting-interaction") return undefined;
  const r = event.receipt;
  return typeof r === "object" && r !== null && !Array.isArray(r) && typeof (r as { verdict?: unknown }).verdict === "string" ? (r as Record<string, unknown>) : undefined;
}

/** Ending of a `StreamCompleted` event (or any result-shaped object). Paused and successful runs set no `runFailed`. */
export function completionEnding(event: object): CompletionEnding {
  const o = turnOutcomeOf(event);
  const receipt = receiptOf(event);
  return {
    ...(NOT_SUCCESS.has(o.ending) ? { runFailed: runEndingOf(o) } : {}),
    ...(o.deliverables ? { deliverables: o.deliverables } : {}),
    ...(receipt ? { receipt } : {}),
  };
}

const runEndingOf = (o: TurnOutcome): TurnRunEnding => ({
  ending: o.ending as NonNullable<TurnRunEnding["ending"]>,
  ...(o.terminatedBy ? { terminatedBy: o.terminatedBy } : {}),
  ...(o.error ? { error: o.error } : {}),
  ...(o.abstention ? { abstention: o.abstention } : {}),
  ...(o.unfinished && o.unfinished.length > 0 ? { unfinished: o.unfinished } : {}),
  ...(o.interruptedBy ? { interruptedBy: o.interruptedBy } : {}),
  ...(o.userInterrupt ? { userInterrupt: o.userInterrupt } : {}),
});

/** A server-stored outcome (`trace.outcome`) as a turn ending; fields absent on older rows stay absent. */
export function storedRunEnding(o: TurnRunEnding): TurnRunEnding {
  return {
    ...(o.ending ? { ending: o.ending } : {}),
    ...(o.terminatedBy ? { terminatedBy: o.terminatedBy } : {}),
    ...(o.error ? { error: o.error } : {}),
    ...(o.abstention ? { abstention: o.abstention } : {}),
    ...(o.unfinished && o.unfinished.length > 0 ? { unfinished: o.unfinished } : {}),
    ...((o.ending === "interrupted" || o.ending === "partial") && (o.interruptedBy === "user" || o.interruptedBy === "disconnect")
      ? { interruptedBy: o.interruptedBy }
      : {}),
    ...(o.userInterrupt === "pause" && o.interruptedBy === "user" ? { userInterrupt: o.userInterrupt } : {}),
  };
}

/** The ui-core outcome of a chat turn, for `buildTurnTranscript`; `undefined` for a plain success. */
export function chatTurnOutcome(turn: {
  readonly content: string;
  readonly runFailed?: TurnRunEnding;
  readonly deliverables?: readonly TurnDeliverable[];
}): TurnOutcome | undefined {
  const r = turn.runFailed;
  const deliverables = turn.deliverables && turn.deliverables.length > 0 ? { deliverables: turn.deliverables } : {};
  if (!r) return turn.deliverables?.length ? { ending: "succeeded", ...deliverables } : undefined;
  const ending = r.ending ?? "failed";
  const split = ending === "partial" ? splitUnfinished(turn.content) : undefined;
  const unfinished = (r.unfinished ?? split?.unfinished)?.filter((x) => x !== USER_STOP_CRITERION);
  return {
    ending,
    ...(r.terminatedBy ? { terminatedBy: r.terminatedBy } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.abstention ? { abstention: r.abstention } : {}),
    ...(split ? { draft: split.draft } : {}),
    ...(unfinished && unfinished.length > 0 ? { unfinished } : {}),
    ...(r.interruptedBy ? { interruptedBy: r.interruptedBy } : {}),
    ...(r.userInterrupt ? { userInterrupt: r.userInterrupt } : {}),
    ...deliverables,
  };
}

/** Tone of an ending: a crash is an error, a partial run is a warning, an abstention and files are quiet. */
export type EndingTone = "error" | "warn" | "quiet";

/** The header badge of a turn whose run did not succeed. */
export function endingBadge(r: TurnRunEnding): { readonly label: string; readonly title: string; readonly tone: EndingTone } {
  const how = r.terminatedBy && r.terminatedBy !== "abstained" ? ` (${r.terminatedBy})` : "";
  switch (r.ending) {
    case "abstained":
      return { label: "abstained", tone: "quiet", title: "The agent declined to answer; the reason is below. Open the trace for detail." };
    case "partial":
      // The user's own stop is a partial result they chose, not a warning.
      if (r.interruptedBy === "user") {
        return r.userInterrupt === "pause"
          ? { label: "paused by you", tone: "quiet", title: "You paused this reply; the answer so far is shown. Resume picks it up where it left off." }
          : { label: "stopped by you", tone: "quiet", title: "You stopped this reply; the answer so far is shown. Continue picks it up where it left off; Retry runs it again." };
      }
      return { label: "partial", tone: "warn", title: `The run stopped${how} with a draft and unfinished items, listed below.` };
    case "interrupted":
      if (r.interruptedBy === "user" && r.userInterrupt === "pause") {
        return { label: "paused", tone: "quiet", title: "You paused this reply before it finished. Resume picks it up where it left off." };
      }
      return r.interruptedBy === "user"
        ? { label: "stopped", tone: "quiet", title: "You stopped this reply before it finished. Continue picks it up where it left off; Retry runs it again." }
        : { label: "interrupted", tone: "warn", title: "The reply was cut off before it finished; the cause is below. Retry runs it again." };
    default:
      return { label: "did not finish", tone: "error", title: `The run did not finish${how}; no answer was given. The cause is below; open the trace for detail.` };
  }
}

/** The closing note of a turn or run: heading, one cause line and a list. `undefined` for a plain success. */
export interface EndingNote {
  readonly kind: "failed" | "partial" | "abstained" | "interrupted" | "files";
  readonly tone: EndingTone;
  /** Kit icon (`lib/icons.ts`). */
  readonly icon: IconName;
  readonly heading: string;
  /** The cause (failed, partial) or the reason (abstained), one display line. */
  readonly line?: string;
  /** Unfinished items (partial), missing inputs (abstained) or produced files. */
  readonly items: readonly string[];
}

const squash = (s: string | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

/**
 * Whether an abstained turn's answer already gives the abstention reason (the
 * model wrote its decline as the answer). The harness can cut the reason from
 * that text mid-word, so a reason whose text up to its last whole word is in
 * the answer counts. Candidate for ui-core's transcript `ending` segment.
 */
export function abstentionInAnswer(answer: string | undefined, o: TurnOutcome): boolean {
  if (o.ending !== "abstained") return false;
  const text = squash(answer);
  const reason = squash(o.abstention?.reason).replace(/[\s.…]+$/, "");
  if (text === "" || reason === "") return false;
  if (text.includes(reason)) return true;
  const whole = reason.slice(0, reason.lastIndexOf(" "));
  return whole.length >= 30 && text.includes(whole);
}

/**
 * Display model for an outcome's closing note. `reasonInAnswer`
 * (`abstentionInAnswer`): the answer above already gives the abstention's
 * reason, so the note marks the decline without repeating it.
 */
export function endingNote(o: TurnOutcome, opts: { readonly reasonInAnswer?: boolean } = {}): EndingNote | undefined {
  const files = (o.deliverables ?? []).filter((d) => d.produced).map((d) => d.spec);
  switch (o.ending) {
    case "abstained": {
      const line = opts.reasonInAnswer ? undefined : runErrorLine(o.abstention?.reason ?? o.error);
      return {
        kind: "abstained",
        tone: "quiet",
        icon: "ban",
        heading: opts.reasonInAnswer ? "The agent declined; its reason is above" : "The agent abstained",
        ...(line ? { line } : {}),
        items: (o.abstention?.missing ?? []).map((m) => `missing: ${m}`),
      };
    }
    case "partial": {
      if (o.interruptedBy === "user") {
        const paused = o.userInterrupt === "pause";
        return { kind: "partial", tone: "quiet", icon: paused ? "clock" : "stop", heading: `${paused ? "Paused" : "Stopped"} by you; the answer so far is above`, items: o.unfinished ?? [] };
      }
      const line = o.unfinished && o.unfinished.length > 0 ? undefined : runErrorLine(o.error);
      return { kind: "partial", tone: "warn", icon: "clock", heading: "Unfinished", ...(line ? { line } : {}), items: o.unfinished ?? [] };
    }
    case "failed": {
      const line = runErrorLine(o.error);
      return { kind: "failed", tone: "error", icon: "alert", heading: "Run error", ...(line ? { line } : {}), items: [] };
    }
    case "interrupted": {
      const line = runErrorLine(o.error);
      return {
        kind: "interrupted",
        tone: o.interruptedBy === "user" ? "quiet" : "warn",
        icon: o.interruptedBy === "user" ? "stop" : "unlink",
        heading: o.interruptedBy === "user" ? (o.userInterrupt === "pause" ? "Paused" : "Stopped") : "Interrupted",
        ...(line ? { line } : {}),
        items: [],
      };
    }
    case "succeeded":
      return files.length > 0 ? { kind: "files", tone: "quiet", icon: "file", heading: "Produced", items: files } : undefined;
    default:
      return undefined;
  }
}

/**
 * How a desk run ended, from its `AgentCompleted` payload (`success`, `error`,
 * `outcome.status`, `outcome.outstanding`, `output`). `undefined` until the run
 * completes or when it succeeded.
 */
export function runEnding(events: readonly { readonly type: string; readonly payload: Readonly<Record<string, unknown>> }[]): TurnOutcome | undefined {
  const done = events.findLast((e) => e.type === "AgentCompleted");
  if (!done) return undefined;
  const o = turnOutcomeOf(done.payload);
  return o.ending === "succeeded" ? undefined : o;
}

/**
 * A turn that ended without a recorded outcome (`incomplete`, no `runFailed`, not
 * a user stop): rows written before outcomes were stored. It still gets a closing
 * note with Retry instead of a bare "Did not finish" tick (Bench spec 3.4, B2).
 */
export function bareEnding(turn: { readonly streaming?: boolean; readonly incomplete?: boolean; readonly runFailed?: unknown; readonly cancelled?: boolean }): boolean {
  return turn.streaming !== true && turn.incomplete === true && turn.runFailed === undefined && turn.cancelled !== true;
}
