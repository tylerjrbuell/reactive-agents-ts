/**
 * Harness rows: the moments the framework's harness stepped into a run, worded
 * for the Timeline (a repeated tool failure, a redirect, an early stop, a loop
 * guard, dropped calls, a verifier or grounding verdict). Cortex never decides
 * any of this: it reads the trace events the framework already records
 * (`packages/trace/src/events.ts`) and gives each a label, a severity and a
 * one-line reason.
 *
 * One entry in `RULES` per trace kind; an unknown kind, an unknown decision
 * type or a guard the table does not name maps to nothing and stays where it
 * was (a plain control row). A new rule is one table entry.
 *
 * Pure: no store, no DOM. Both timeline builders (the live run store and the
 * chat trace's tracer JSONL) finish their rows through {@link withHarnessRows}.
 */
import type { TraceEvent } from "@reactive-agents/trace";
import { verdictReadingOf } from "@reactive-agents/ui-core";
import type { TimelineRow } from "./stores/timeline-filter.js";

/** What kind of harness step a row reports. */
export type HarnessRowKind = "failure-streak" | "redirect" | "early-stop" | "loop" | "dropped-calls" | "grounding" | "verifier";
/** How much the step matters: `bad` ended or damaged the run, `warn` steered it, `info` is a pass. */
export type HarnessSeverity = "info" | "warn" | "bad";

/** One harness row (a Timeline row's `harness`). */
export interface HarnessRow {
  readonly kind: HarnessRowKind;
  readonly severity: HarnessSeverity;
  /** Collapsed one-liner: the label, then the reason. */
  readonly title: string;
  /** The one-line human reason (the framework's own words where it gave one). */
  readonly reason: string;
  /** The timeline's loop number for this row (the key "Inspect call" resolves a call by). */
  readonly loop: number;
  /** The tool the step is about, when the event names one. */
  readonly relatedToolName?: string;
  /** Failures in a row (`failure-streak` only). */
  readonly count?: number;
}

/** A rule's output: everything but the loop, which the row's position gives. */
type Draft = Omit<HarnessRow, "loop" | "title">;

const LABEL: Record<HarnessRowKind, string> = {
  "failure-streak": "Repeated failure",
  redirect: "Redirect",
  "early-stop": "Early stop",
  loop: "Loop guard",
  "dropped-calls": "Dropped calls",
  grounding: "Grounding",
  verifier: "Verifier",
};

const text = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const meta = (e: { metadata?: unknown }): Record<string, unknown> =>
  e.metadata !== null && typeof e.metadata === "object" ? (e.metadata as Record<string, unknown>) : {};
const toolIn = (s: string): string | undefined => /"([^"]+\/[^"]+|[^"\s]+)"/.exec(s)?.[1];

/** Guard names mapped to a row kind; only a non-pass outcome is a harness step. */
const GUARD_KINDS: Readonly<Record<string, HarnessRowKind>> = {
  dispatcher_early_stop: "early-stop",
  "ri-early-stop": "early-stop",
  pending_batch: "dropped-calls",
  loop_resolution: "loop",
  loop_guidance: "loop",
  repetition_guard: "loop",
  low_delta_guard: "loop",
  duplicate_guard: "loop",
  action_grounding: "grounding",
  zero_evidence_stand_down: "grounding",
  // The framework removed this guard (it could never fire); the id stays mapped so traces recorded before that still read as grounding.
  unconsumed_evidence_guard: "grounding",
  exit_gate: "redirect",
};

type Rule<K extends TraceEvent["kind"]> = (e: Extract<TraceEvent, { kind: K }>) => Draft | undefined;

const guardRule: Rule<"guard-fired"> = (e) => {
  const kind = typeof e.guard === "string" ? GUARD_KINDS[e.guard] : undefined;
  if (kind === undefined || e.outcome === "pass") return undefined;
  const m = meta(e);
  if (kind === "dropped-calls") {
    const calls = Array.isArray(m.calls) ? m.calls.filter((c): c is string => typeof c === "string") : [];
    const reason = calls.length > 0 ? `${calls.length} tool call${calls.length === 1 ? "" : "s"} never ran: ${calls.join(", ")}` : "tool calls were dropped when the run ended";
    return { kind, severity: "warn", reason, ...(calls[0] ? { relatedToolName: calls[0] } : {}) };
  }
  const outstanding = Array.isArray(m.outstanding) ? text(m.outstanding[0]) : "";
  const why = text(m.evaluatorReason) || outstanding || text(e.reason) || e.guard;
  const reason = e.guard === "exit_gate" ? `the exit gate held the run: ${why}` : why;
  const severity: HarnessSeverity = kind === "early-stop" ? "bad" : "warn";
  const tool = toolIn(reason);
  return { kind, severity, reason: clip(reason, 200), ...(tool ? { relatedToolName: tool } : {}) };
};

/** Signal kinds that steer the run; a plain `nudge` / `dispatcher-status` / `other` is routine and not a row. */
const STEERING_SIGNALS: ReadonlySet<string> = new Set(["redirect", "block", "completion-gap", "rule-violation", "loop-graceful"]);

/** The rule table: one entry per trace kind this module reads. */
const RULES: {
  readonly [K in "decision-evaluated" | "harness-signal-injected" | "guard-fired" | "verifier-verdict"]: Rule<K>;
} = {
  "decision-evaluated": (e) => {
    if (e.decisionType !== "tool-failure-redirect") return undefined;
    const reason = text(e.reason);
    if (reason === "") return undefined;
    const tool = toolIn(reason);
    return { kind: "redirect", severity: "warn", reason: clip(reason, 200), ...(tool ? { relatedToolName: tool } : {}) };
  },
  "harness-signal-injected": (e) => {
    if (!STEERING_SIGNALS.has(e.signalKind)) return undefined;
    const reason = text(e.contentPreview);
    if (reason === "") return undefined;
    const m = meta(e);
    const tool = e.targetTool ?? (typeof m.toolName === "string" ? m.toolName : undefined);
    return { kind: e.signalKind === "loop-graceful" ? "loop" : "redirect", severity: "warn", reason: clip(reason, 200), ...(tool ? { relatedToolName: tool } : {}) };
  },
  "guard-fired": guardRule,
  "verifier-verdict": (e) => {
    if (typeof e.verified !== "boolean") return undefined;
    // `severity` is on the event the framework publishes; the trace type may not list it yet.
    const reading = verdictReadingOf(e as typeof e & { readonly severity?: unknown });
    if (reading === "warned") return { kind: "verifier", severity: "warn", reason: clip(`Verified with warnings${text(e.summary) ? `: ${text(e.summary)}` : ""}`, 200) };
    const summary = text(e.summary) || (e.verified ? "passed" : "did not pass");
    return { kind: "verifier", severity: e.verified ? "info" : "bad", reason: clip(summary, 200) };
  },
};

/** Trace kinds the rule table reads (the conformance test pins it to the table). */
export const HARNESS_RULE_KINDS: readonly string[] = Object.keys(RULES);

/**
 * The harness row for one trace event, or `undefined` when the event is not a
 * harness step (or its payload is too thin to word one). `loop` is the
 * timeline loop the event sits in.
 */
export function harnessRowOf(trace: TraceEvent, loop: number): HarnessRow | undefined {
  const draft = draftOf(trace);
  return draft ? { ...draft, loop, title: `${LABEL[draft.kind]}: ${draft.reason}` } : undefined;
}

/** Narrow the event to its rule's kind (the table is the only list of kinds). */
function draftOf(trace: TraceEvent): Draft | undefined {
  switch (trace.kind) {
    case "decision-evaluated":
      return RULES["decision-evaluated"](trace);
    case "harness-signal-injected":
      return RULES["harness-signal-injected"](trace);
    case "guard-fired":
      return RULES["guard-fired"](trace);
    case "verifier-verdict":
      return RULES["verifier-verdict"](trace);
    default:
      return undefined;
  }
}

/** Collapsed one-liner for a mapped event, or `undefined` (the timeline's `traceTitle` asks this first). */
export function harnessTitleOf(trace: TraceEvent): string | undefined {
  return harnessRowOf(trace, 0)?.title;
}

/** Whether the event is a harness step (the timeline's category). */
export function isHarnessEvent(trace: TraceEvent): boolean {
  return harnessRowOf(trace, 0) !== undefined;
}

function streakRow(tool: string, count: number, lastError: string, source: TimelineRow): TimelineRow {
  const err = clip(lastError, 140);
  const reason = `${tool} failed ${count} times in a row${err ? `: ${err}` : ""}`;
  const harness: HarnessRow = {
    kind: "failure-streak",
    severity: count >= 3 ? "bad" : "warn",
    title: `${LABEL["failure-streak"]}: ${reason}`,
    reason,
    loop: source.iteration,
    relatedToolName: tool,
    count,
  };
  return {
    id: `${source.seq}-harness-failure-streak`,
    seq: source.seq,
    ts: source.ts,
    iteration: source.iteration,
    category: "harness",
    kind: "harness-failure-streak",
    title: harness.title,
    harness,
  };
}

/**
 * Finish a run's timeline rows: attach each mapped event row's {@link HarnessRow}
 * and its harness title, and add one streak row per run of consecutive failed
 * calls to the same tool (two or more, collapsed with a count that grows as the
 * streak does). A success, or a call to another tool, ends the streak.
 */
export function withHarnessRows(rows: readonly TimelineRow[]): TimelineRow[] {
  const out: TimelineRow[] = [];
  interface Streak { tool: string; count: number; at: number }
  // The initial `null` would narrow `streak` to `never` inside the loop.
  let streak = null as Streak | null;
  for (const r of rows) {
    const t = r.trace;
    if (t === undefined) {
      out.push(r);
      continue;
    }
    const h = harnessRowOf(t, r.iteration);
    out.push(h ? { ...r, category: "harness", title: h.title, harness: h } : r);
    if (t.kind !== "tool-call-end") continue;
    const end = t;
    // Ontology (replaced call): a harness-replaced call never ran the tool and must not count toward a tool failure streak.
    if (end.replaced !== undefined) continue;
    if (end.ok !== false) {
      if (streak?.tool === end.toolName) streak = null;
      continue;
    }
    const lastError = text(end.error);
    if (streak?.tool !== end.toolName) {
      streak = { tool: end.toolName, count: 1, at: -1 };
      continue;
    }
    streak.count += 1;
    const placed = out[streak.at];
    if (placed) {
      out[streak.at] = streakRow(end.toolName, streak.count, lastError, placed); // the row grows in place
    } else {
      out.push(streakRow(end.toolName, streak.count, lastError, r)); // the second failure makes it a streak
      streak.at = out.length - 1;
    }
  }
  return out;
}
