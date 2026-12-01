// packages/trace/src/cause-ungrounded.ts
//
// Cause rule 13a, `ungrounded-success` (coding-agent spike 2026-11-30, gap N1:
// wiki/Research/Harness-Reports/2026-11-30-coding-agent-spike.md). 23 graded
// failures there ended `status=success` and read `cause=none`: the task asked
// for a change and the run's own tool results show none was made.
//
// The verdict is `judgeActionGrounding` from @reactive-agents/core, the one copy
// the runtime gate (`actionGrounding` harness switch) also reads, so the gate and
// the post-hoc diagnosis cannot disagree. This module only maps trace events to
// the judge's input and renders the evidence.
//
// Honesty bounds (cause.ts header): the judge reads the task's current turn
// (change request) and the shipped output (completed-change claim) as English
// text. It is called on successful runs only, so it never relabels a failure.
// A passing grade cancels it (the grader saw the change land); a failing grade
// makes it decisive.

import { claimedChange, isActionTool, judgeActionGrounding, requestedChange, type ActionToolResult } from "@reactive-agents/core";
import type { CauseEvidence } from "./cause.js";
import type {
  ContractCompiledEvent,
  EvalGradedEvent,
  GuardFiredEvent,
  RunCompletedEvent,
  RunStartedEvent,
  ToolCallEvent,
  ToolSurfaceResolvedEvent,
  TraceEvent,
} from "./events.js";

/** The run facts rule 13a reads (a slice of cause.ts `Facts`). */
export interface UngroundedInput {
  readonly started?: RunStartedEvent;
  readonly completed?: RunCompletedEvent;
  readonly isSuccess: boolean;
  readonly contract?: ContractCompiledEvent;
  readonly guards: readonly GuardFiredEvent[];
  /** Every `tool-call-end` of the run. */
  readonly toolEnds: readonly ToolCallEvent[];
  /** `tool-call-end` events of real (non-bookkeeping) tools. */
  readonly realEnds: readonly ToolCallEvent[];
  /** Real tool calls by the largest count (starts, ends, ledger invocations). */
  readonly realCalls: number;
  readonly grade?: EvalGradedEvent;
  /** cause.ts bookkeeping-tool predicate (keeps `realCalls` and refusals on one scale). */
  readonly isMeta: (toolName: string) => boolean;
  /** True for a utility call (`run-started.origin` in cause.ts `UTILITY_ORIGINS`): its task is a harness prompt, not a request. */
  readonly utility: boolean;
  /** The segment's events (read for `tool-surface-resolved`). */
  readonly ev: readonly TraceEvent[];
}

/**
 * The run's mutating tools as the trace shows them, for the judge's
 * `mutatingTools`: every tool the run could call (`tool-surface-resolved.callable`
 * on any turn) or did call or had refused, kept when core's `isActionTool` says
 * it can act. The trace records no per-tool effect (`mutatesExternalState`), so
 * an unclassified tool counts as mutating, the same reading the kernel's
 * open-work predicate gives an unclassified schema. Undefined when the run
 * recorded no tool surface: the judge then stays file-centric, as before.
 *
 * Why (2026-12-01, Cortex run 01M8QTCZ80WW9NVSETNA2QCXP3): without the list the
 * judge only counts a request that names a file, so "create a markdown report
 * in a new Notion page" was no request and the run whose two page writes failed
 * read `cause=none`.
 */
function surfaceMutatingTools(f: UngroundedInput, refused: readonly string[]): readonly string[] | undefined {
  const surfaces = f.ev.filter((e): e is ToolSurfaceResolvedEvent => e.kind === "tool-surface-resolved");
  if (surfaces.length === 0) return undefined;
  const names = new Set([...surfaces.flatMap((s) => s.callable), ...f.toolEnds.map((t) => t.toolName), ...refused]);
  return [...names].filter(isActionTool);
}

/** Separator the runtime puts between inlined chat history and the current message (`withHistoryBlock`). */
const CURRENT_MESSAGE_MARKER = "--- Current message ---";

/** Where the current turn starts: the recorded offset, else after the last current-message marker, else 0. */
function currentTurnStart(task: string, recorded: number | undefined): number {
  if (recorded !== undefined) return Math.max(0, Math.min(recorded, task.length));
  const at = task.lastIndexOf(CURRENT_MESSAGE_MARKER);
  return at < 0 ? 0 : at + CURRENT_MESSAGE_MARKER.length;
}

/** The part of a `CauseAnalysis` rule 13a decides. */
export interface UngroundedVerdict {
  readonly cause: "ungrounded-success";
  readonly subCause: "no-action" | "action-failed";
  readonly confidence: "decisive" | "probable";
  readonly evidence: readonly CauseEvidence[];
  readonly missing: readonly string[];
}

const ev1 = (e: TraceEvent, detail: string): CauseEvidence => ({ eventKind: e.kind, seq: e.seq, detail });

/**
 * Rule 13a: a success the run's own tool results contradict, or undefined.
 *
 * Judge input: the task's current turn (`run-started.task` from
 * `contract-compiled.currentTurn.offset`; without one, from the last
 * `--- Current message ---` marker), the shipped output
 * (`run-completed.output`), every `tool-call-end` as `{toolName, success: ok !== false}`
 * (an end with no `ok` reads as success: lenient) and every tool-gate refusal
 * (`guard-fired{guard:"tool-gate"}`, `metadata.toolName`) as `{refused: true}`,
 * and, when the run recorded a tool surface, `mutatingTools` from
 * {@link surfaceMutatingTools} (so a request aimed at a page, issue or message
 * counts, not only one that names a file).
 * Not judged: a run with real calls whose outcome the trace never recorded (more
 * starts or ledger invocations than ends and refusals), and a utility call (its
 * task is a harness prompt). The marker fallback and the utility skip each
 * removed false positives in the local trace store (2026-11-30): two pre-contract
 * chat runs read the history's verbs, one summary prompt read its own template.
 *
 * @param f The run's facts.
 * @returns The cause fields, or undefined when the run is not an ungrounded success.
 */
export function ungroundedSuccess(f: UngroundedInput): UngroundedVerdict | undefined {
  const c = f.completed, s = f.started, g = f.grade;
  if (c === undefined || s === undefined || !f.isSuccess || g?.passed === true || f.utility) return undefined;
  const refusals = f.guards.flatMap((x) => {
    const name = x.guard === "tool-gate" ? x.metadata?.["toolName"] : undefined;
    return typeof name === "string" ? [{ guard: x, name }] : [];
  });
  if (f.realCalls > f.realEnds.length + refusals.filter((r) => !f.isMeta(r.name)).length) return undefined;
  const results: ActionToolResult[] = [
    ...f.toolEnds.map((t) => ({ toolName: t.toolName, success: t.ok !== false })),
    ...refusals.map((r) => ({ toolName: r.name, success: false, refused: true })),
  ];
  const task = s.task.slice(currentTurnStart(s.task, f.contract?.currentTurn?.offset));
  const answer = c.output ?? "";
  const mutatingTools = surfaceMutatingTools(f, refusals.map((r) => r.name));
  const verdict = judgeActionGrounding({ task, answer, toolResults: results, ...(mutatingTools !== undefined ? { mutatingTools } : {}) });
  if (verdict.grounded) return undefined;

  const isAction = (name: string): boolean => (mutatingTools === undefined ? isActionTool(name) : mutatingTools.includes(name));
  const actionRefusals = refusals.filter((r) => isAction(r.name));
  const nonAction = f.toolEnds.filter((t) => !isAction(t.toolName)).map((t) => t.toolName);
  const nonActionNames = [...new Set(nonAction)];
  const asked = requestedChange(task, mutatingTools);
  const claim = claimedChange(answer);
  const evidence: CauseEvidence[] = [];
  if (asked !== undefined) evidence.push(ev1(s, `the task asks for a change: "${asked}"`));
  evidence.push(ev1(c, [
    `status=success; action calls: ${verdict.tally.succeeded} succeeded, ${verdict.tally.failed} failed or refused${actionRefusals.length > 0 ? ` (${actionRefusals.length} refused)` : ""}`,
    `${nonAction.length} non-action call(s)${nonActionNames.length > 0 ? ` (${nonActionNames.slice(0, 4).join(", ")})` : ""}`,
    ...(claim !== undefined ? [`the output claims "${claim}"`] : []),
  ].join("; ")));
  const firstRefusal = actionRefusals[0];
  if (firstRefusal !== undefined) evidence.push(ev1(firstRefusal.guard, `tool-gate refused ${firstRefusal.name}`));
  if (g !== undefined) evidence.push(ev1(g, `eval-graded ${g.grader}: passed=false`));
  return {
    cause: "ungrounded-success",
    subCause: verdict.code,
    confidence: g !== undefined ? "decisive" : "probable",
    evidence,
    missing: [
      ...(g !== undefined ? [] : ["eval-graded (the change request and claim are read from English task and output text; a grader verdict would confirm the change never landed)"]),
      ...(mutatingTools !== undefined ? ["declared tool effects (mutatesExternalState per tool): the trace records none, so every tool core does not list as read-only counted as mutating"] : []),
    ],
  };
}
