// packages/trace/src/cause-facts.ts
//
// The run facts the cause classifier (cause.ts) reads, gathered once per run
// segment, plus the small metadata readers its rules share. Extracted from
// cause.ts (2026-12-01) to keep that file under the 1,000-line ceiling; the
// rules and their order stay in cause.ts.

import { META_TOOLS } from "@reactive-agents/core";
import type { Trace } from "./replay.js";
import type { CauseEvidence, FailureCause } from "./cause.js";
import type {
  TraceEvent,
  GuardFiredEvent,
  RunStartedEvent,
  RunCompletedEvent,
  RunAbortedEvent,
  RunPausedEvent,
  ToolCallEvent,
  VerifierVerdictEvent,
  AssessmentEvent,
  ToolSurfaceResolvedEvent,
  ContractCompiledEvent,
  KernelStateSnapshotEvent,
  LedgerEntryTraceEvent,
  LLMExchangeEvent,
  EvalGradedEvent,
  HarnessSignalInjectedEvent,
} from "./events.js";

/** True for a harness bookkeeping tool (not work on the task). */
export const isMeta = (name: string): boolean => META_TOOLS.has(name);

/** A guard event's metadata record. */
export type Meta = Readonly<Record<string, unknown>>;
/** Metadata of a guard event (empty when absent). */
export const metaOf = (g: GuardFiredEvent | undefined): Meta => g?.metadata ?? {};
/** A numeric metadata field, or undefined. */
export const num = (m: Meta, k: string): number | undefined => {
  const v = m[k];
  return typeof v === "number" ? v : undefined;
};
/** A string metadata field, or undefined. */
export const str = (m: Meta, k: string): string | undefined => {
  const v = m[k];
  return typeof v === "string" ? v : undefined;
};
/** A nested record metadata field, or undefined. */
export const rec = (m: Meta, k: string): Meta | undefined => {
  const v = m[k];
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Meta) : undefined;
};

/** One rule's verdict. */
export interface Verdict {
  readonly cause: FailureCause;
  readonly subCause?: string;
  readonly evidence: readonly CauseEvidence[];
  /** Signals absent that would upgrade `probable` to `decisive`. */
  readonly needs: readonly string[];
}

/** Everything the cause rules read from one run. */
export interface Facts {
  readonly ev: readonly TraceEvent[];
  readonly started?: RunStartedEvent;
  readonly completed?: RunCompletedEvent;
  readonly aborted?: RunAbortedEvent;
  /** Last `run-paused`: the segment stopped at an approval or input gate. */
  readonly paused?: RunPausedEvent;
  readonly lastSnap?: KernelStateSnapshotEvent;
  readonly guards: readonly GuardFiredEvent[];
  readonly terminalDecision?: GuardFiredEvent;
  readonly override?: GuardFiredEvent;
  readonly deliverable?: GuardFiredEvent;
  readonly status?: RunCompletedEvent["status"];
  readonly isSuccess: boolean;
  readonly terminatedBy?: string;
  readonly toolEnds: readonly ToolCallEvent[];
  readonly realEnds: readonly ToolCallEvent[];
  readonly realCalls: number;
  readonly metaCalls: number;
  readonly visibleReal: readonly string[];
  readonly hasSurface: boolean;
  readonly assessments: readonly AssessmentEvent[];
  readonly contract?: ContractCompiledEvent;
  readonly terminalVerdicts: readonly VerifierVerdictEvent[];
  /** Last `llm-exchange` whose response carries an in-band error. */
  readonly llmError?: { readonly event: TraceEvent; readonly errorClass: string; readonly message: string };
  /** Last deterministic grader verdict appended to the trace (`eval-graded`). */
  readonly grade?: EvalGradedEvent;
  /** Last exhausted `runaway_recovery` block guard. */
  readonly runawayGuard?: GuardFiredEvent;
  /** Last `thinking-runaway` block signal. */
  readonly runawaySignal?: HarnessSignalInjectedEvent;
}

/** An ordered cause rule: a {@link Verdict} or `undefined`. */
export type Rule = (f: Facts) => Verdict | undefined;

/** One evidence entry anchored at `e`. */
export const ev1 = (e: TraceEvent, detail: string): CauseEvidence => ({ eventKind: e.kind, seq: e.seq, detail });

/** Gather the {@link Facts} of one run segment. */
export function gatherFacts(trace: Trace): Facts {
  const ev = trace.events;
  const guards = ev.filter((e): e is GuardFiredEvent => e.kind === "guard-fired");
  const completed = ev.filter((e): e is RunCompletedEvent => e.kind === "run-completed").at(-1);
  const lastSnap = ev.filter((e): e is KernelStateSnapshotEvent => e.kind === "kernel-state-snapshot").at(-1);
  const terminalDecision = guards.filter((g) => g.guard === "terminal_decision").at(-1);
  const toolEnds = ev.filter((e): e is ToolCallEvent => e.kind === "tool-call-end");
  const toolStarts = ev.filter((e): e is ToolCallEvent => e.kind === "tool-call-start");
  const realEnds = toolEnds.filter((t) => !isMeta(t.toolName));
  // Ledger tool invocations also count (a delegating parent invokes one tool
  // directly but its ledger carries the delegated tree — analyze.ts `toolFacts`).
  const ledgerReal = ev
    .filter((e): e is LedgerEntryTraceEvent => e.kind === "ledger-entry")
    .flatMap((e) => e.entries)
    .filter((r) => r.kind === "tool-invocation" && typeof r.toolName === "string" && !isMeta(r.toolName)).length;
  const eventReal = toolStarts.filter((t) => !isMeta(t.toolName)).length;
  const surface = ev.filter((e): e is ToolSurfaceResolvedEvent => e.kind === "tool-surface-resolved").at(-1);
  const tdMeta = metaOf(terminalDecision);
  const lastLlmErr = ev
    .filter((e): e is LLMExchangeEvent => e.kind === "llm-exchange" && e.response?.error !== undefined)
    .at(-1);
  const terminatedBy =
    completed?.terminatedBy ?? str(tdMeta, "terminatedBy") ?? terminalDecision?.reason ?? lastSnap?.terminatedBy;
  const grade = ev.filter((e): e is EvalGradedEvent => e.kind === "eval-graded").at(-1);
  const runawayGuard = guards
    .filter((g) => g.guard === "runaway_recovery" && g.outcome === "block" && metaOf(g)["exhausted"] === true)
    .at(-1);
  const runawaySignal = ev
    .filter((e): e is HarnessSignalInjectedEvent => e.kind === "harness-signal-injected" && e.origin === "thinking-runaway" && e.signalKind === "block")
    .at(-1);
  return {
    ...(grade !== undefined ? { grade } : {}),
    ...(runawayGuard !== undefined ? { runawayGuard } : {}),
    ...(runawaySignal !== undefined ? { runawaySignal } : {}),
    ev,
    started: ev.find((e): e is RunStartedEvent => e.kind === "run-started"),
    completed,
    aborted: ev.filter((e): e is RunAbortedEvent => e.kind === "run-aborted").at(-1),
    paused: ev.filter((e): e is RunPausedEvent => e.kind === "run-paused").at(-1),
    lastSnap,
    guards,
    terminalDecision,
    override: guards.filter((g) => g.guard === "terminal_status_override").at(-1),
    deliverable: guards.filter((g) => g.guard === "deliverable_decision").at(-1),
    status: completed?.status,
    isSuccess: completed?.status === "success",
    ...(terminatedBy !== undefined ? { terminatedBy } : {}),
    toolEnds,
    realEnds,
    realCalls: Math.max(ledgerReal, eventReal, realEnds.length),
    metaCalls: toolStarts.filter((t) => isMeta(t.toolName)).length,
    visibleReal: (surface?.visible ?? []).filter((n) => !isMeta(n)),
    hasSurface: surface !== undefined,
    assessments: ev.filter((e): e is AssessmentEvent => e.kind === "assessment"),
    contract: ev.filter((e): e is ContractCompiledEvent => e.kind === "contract-compiled").at(0),
    ...(lastLlmErr?.response?.error
      ? { llmError: { event: lastLlmErr, errorClass: lastLlmErr.response.error.class, message: lastLlmErr.response.error.message } }
      : {}),
    terminalVerdicts: ev.filter(
      (e): e is VerifierVerdictEvent => e.kind === "verifier-verdict" && e.terminal && e.source !== "runtime",
    ),
  };
}

/** Compact rendering of a guard's `{counter, observed, threshold}` evidence. */
export function guardEvidence(g: GuardFiredEvent): { text: string; hasCounter: boolean } {
  const m = metaOf(g);
  const counter = str(m, "counter");
  const observed = num(m, "observed");
  const threshold = num(m, "threshold");
  if (counter !== undefined && observed !== undefined && threshold !== undefined) {
    return { text: `${g.guard}: ${counter} ${observed}/${threshold}`, hasCounter: true };
  }
  return { text: `${g.guard}: ${g.reason.slice(0, 80)}`, hasCounter: false };
}
