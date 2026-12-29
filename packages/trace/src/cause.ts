// packages/trace/src/cause.ts
//
// Deterministic failure-cause classifier (audit 2026-11-03 §1.5).
//
// `analyzeRun` reports WHAT the harness did (interventions, costs, tool
// outcomes). This module answers WHY the run ended the way it did: an ordered
// list of pure predicates over trace events, first match wins.
//
// HONESTY RULES (load-bearing — do not relax):
//   - Reads trace events ONLY. Never model text, never the task wording. One
//     bounded exception, warning-level only: on a successful run with zero real
//     tool calls, `tool-claim.ts` reads the task's current turn and the shipped
//     output for a tool the task named as a tool (or the output showed as a
//     command) that was never called. It can only turn `none` into
//     `success-with-warning`; it never marks a run failed. Rule 13a reads the
//     same two texts (core's action-grounding judge) and only relabels a success.
//   - Never guesses. A rule that matches on a legacy fallback field (rather
//     than the authoritative signal) reports `probable` and names the missing
//     signal in `missing`. A run no rule can explain, from a trace too thin to
//     tell, reports `insufficient-trace` with cause `undetermined`.
//   - `unexplained` is a RESIDUAL, never a positive finding: it means "the
//     trace was sufficient and no rule fired". The audit's `model-incapable`
//     label needs a cross-model comparison set and is intentionally NOT
//     assigned here (cohort-only, see `cohort.ts`).
//
// Rules implemented (first match wins; process-failure rules 7, 8, 8b, 10-12
// only run on non-success outcomes):
//   0 direct-chat (not a run)
//   1 timeout / user-stop / aborted (run-aborted.reason, else its error tag or
//     causeClass) | paused (run-paused, else for older traces no terminal
//     event and a last terminal_decision with authority `pause`: the run
//     waits for approval or input, not a failure) |
//     incomplete-trace (neither run-completed nor run-aborted)
//   1b user-stop/stop-requested (a run-completed the user's stop ended:
//     terminatedBy=stop_requested or a `user-stop` status override)
//   2 provider-error     2b strategy-error (the strategy body failed; checked
//     before provider-error, which keeps runs a provider error ended)
//   3 satisfiability-abstain
//   4 terminal-mislabel (incl. run-completed.status vs outcome contradiction,
//     and a status override that failed a verified, accepted answer)
//   5 plan-posture-veto  6 never-engaged
//   7 tool-protocol      8 tool-failure       8b wrong-tool-arg
//   9 stall-after-work / loop-after-work / stall-no-progress
//   10 bookkeeping-loop  11 verifier-reject   12 budget-cap
//   13 residual: unexplained (non-success) | success-with-warning | none (success)
//   13b grader-in-trace: a clean-ending run (would be `none` or
//       `success-with-warning`) whose last `eval-graded` event failed is
//       `wrong-answer`. A passing grade never changes a label, and every rule
//       above still wins (the grade explains a WRONG answer, not a process fault).
//   13c tool claim: a success with zero real tool calls whose task asked for a
//       named tool that never ran is `success-with-warning/tool-claim-without-call`.
//   13a ungrounded-success, first in the success residual (cause-ungrounded.ts).
// Not implemented (needs a signal the trace does not carry yet): audit rule 5
// `contract-pollution` (needs requirement provenance, audit rank 8).
//
// One file, several runs: a trace whose runId was reused (Cortex "Continue")
// holds one segment per `run-started`. `analyzeCause` classifies the LAST
// segment only and reports its position in `runSegment` (segments.ts).

import type { Trace } from "./replay.js";
import { subCauseOfClass } from "./cause-subcause.js";
import { ungroundedSuccess } from "./cause-ungrounded.js";
import { lastRunSegment } from "./segments.js";
import { runEndingGuardEvents } from "./guard-run-end.js";
import { verdictRejected, checkFailed } from "./verdict-severity.js";
import { uncalledClaimedTools } from "./tool-claim.js";
import { UNRESOLVED_TOOL_CALL_GUARD, acceptedAfterFailedPass, strategyAcceptedStatusConflict } from "./terminal-predicates.js";
import { isMeta, metaOf, num, str, rec, ev1, gatherFacts, guardEvidence, type Facts, type Rule } from "./cause-facts.js";
import { isReplacedCall } from "./replaced-call.js";
import type { GuardFiredEvent, ToolCallEvent, StrategySwitchedEvent } from "./events.js";

/** Closed set of failure causes (plus `none` for healthy runs and `undetermined`). */
export type FailureCause =
  | "direct-chat"
  | "timeout"
  | "user-stop"
  | "aborted"
  | "paused"
  | "incomplete-trace"
  | "provider-error"
  | "strategy-error"
  | "satisfiability-abstain"
  | "terminal-mislabel"
  | "plan-posture-veto"
  | "never-engaged"
  | "tool-protocol"
  | "tool-failure"
  | "wrong-tool-arg"
  | "stall-after-work"
  | "stall-no-progress"
  | "loop-after-work"
  | "bookkeeping-loop"
  | "verifier-reject"
  | "budget-cap"
  | "unexplained"
  | "wrong-answer"
  | "ungrounded-success"
  | "success-with-warning"
  | "none"
  | "undetermined";

/** How much the trace supports the verdict. */
export type CauseConfidence = "decisive" | "probable" | "insufficient-trace";

/** One trace event that supports the verdict. */
export interface CauseEvidence {
  readonly eventKind: string;
  readonly seq: number;
  readonly detail: string;
}

/** Position of one run among the runs that share a runId in one trace file. */
export interface RunSegmentRef {
  /** 1-based position in recorded order. */
  readonly index: number;
  /** Runs in the file. */
  readonly count: number;
}

/** Output of {@link analyzeCause}. */
export interface CauseAnalysis {
  readonly runId: string;
  readonly cause: FailureCause;
  /** Finer, still-deterministic qualifier (e.g. provider `quota`, `cap-cutoff`). */
  readonly subCause?: string;
  readonly confidence: CauseConfidence;
  readonly evidence: readonly CauseEvidence[];
  /** Trace signals that would have made the verdict decisive but were absent. */
  readonly missing: readonly string[];
  /** The authority that owned the final status (`run-completed.outcome.authority`, else `terminal_decision`). */
  readonly authority?: string;
  /** The kernel's own authority, when a runtime authority replaced it. */
  readonly kernelAuthority?: string;
  /** `run-completed.status`, or `aborted` / `unknown` when no run-completed exists. */
  readonly outcomeStatus: string;
  /**
   * Which run this is when several share the runId in one trace file (a
   * reused runId, e.g. Cortex "Continue"); absent when the file holds one run.
   * `analyzeCause` covers the last run (`index === count`, 1-based); classify
   * another with `runSegments` (segments.ts) and {@link withRunSegment}.
   */
  readonly runSegment?: RunSegmentRef;
}

const PROVIDER_SUBCLASSES: readonly (readonly [RegExp, string])[] = [
  [/credit balance|insufficient[_ ]quota|billing|quota/i, "quota"],
  [/api key|unauthori[sz]ed|\b401\b|\b403\b|authentication/i, "auth"],
  [/rate.?limit|\b429\b/i, "rate"],
  [/not found locally|model.{0,30}not found|does not exist|unknown model/i, "model-not-found"],
  [/\b413\b|too large|context.{0,12}(length|window|overflow)|maximum context/i, "context-overflow"],
  [/not supported|unsupported|reasoning_effort|does not support/i, "unsupported-params"],
  [/timeout|timed out|ETIMEDOUT/i, "timeout"],
  [/ECONNREFUSED|ENOTFOUND|fetch failed|network/i, "network"],
];

/**
 * Provider message shapes for the two classes no error `_tag` carried before
 * 2026-11-10 (copied from `TOKEN_RATE_EXCEEDED` and `MALFORMED_OUTPUT` in
 * `packages/llm-provider/src/error-class.ts`, same order). On a trace with no
 * structural class they win over the tag: older traces tag an Ollama
 * "XML syntax error ...: unexpected EOF" as `LLMRateLimitError` and a Groq
 * per-minute-budget "Request too large" as `LLMContextOverflowError`, and the
 * tag table would read those as `rate` / `context-overflow`.
 */
const UNTAGGED_CLASS_SHAPES: readonly (readonly [RegExp, string])[] = [
  [/request too large for\b.*\b(tokens per min(ute)?|[IO]?TPM)\b/i, "token-rate-exceeded"],
  [/XML syntax error|error parsing tool call|failed to parse tool call|tool call validation failed|tool_use_failed|failed to call a function/i, "malformed-output"],
];

/** Provider error `_tag` (`outcome.errorClass`, in-band exchange error) -> sub-class. Generic `LLMError` falls through to the text table. */
const PROVIDER_CLASS_SUBCLASSES: readonly (readonly [RegExp, string])[] = [
  [/MalformedOutput/i, "malformed-output"],
  [/RateLimit/i, "rate"],
  [/Timeout/i, "timeout"],
  [/ContextOverflow|ContextLength/i, "context-overflow"],
  [/Parse/i, "parse"],
  [/Auth/i, "auth"],
];

const UTILITY_ORIGINS: ReadonlySet<string> = new Set(["cortex-utility"]);


/** A trace holding only `llm-exchange` events (the shared `llm-direct` sink): a direct chat, not a run. */
const ruleDirectChat: Rule = (f) => {
  if (f.started || f.completed || f.aborted) return undefined;
  if (f.ev.length === 0 || !f.ev.every((e) => e.kind === "llm-exchange")) return undefined;
  return {
    cause: "direct-chat",
    evidence: [ev1(f.ev[0]!, `${f.ev.length} llm-exchange event(s), no run-started/run-completed/run-aborted: direct chat path, not an agent run`)],
    needs: [],
  };
};

const ABORT_CAUSES = { timeout: "timeout", "user-stop": "user-stop" } as const;

/**
 * Error `_tag` at the head of `run-aborted.error` (the runtime writes
 * `"<Tag>: <message>"`, `execute-run-exit.ts:describeAbort`) -> sub-cause, for
 * aborts the runtime stamps no `reason` for. Only tags whose meaning is fixed.
 */
const ABORT_TAG_SUBCAUSE: Readonly<Record<string, string>> = {
  GuardrailViolationError: "guardrail-block",
  BehavioralContractViolationError: "contract-violation",
  KillSwitchTriggeredError: "kill-switch",
};
const abortTagSubCause = (error: string | undefined): string | undefined => {
  const tag = /^([A-Za-z]+Error)\b/.exec(error ?? "")?.[1];
  return tag !== undefined && Object.prototype.hasOwnProperty.call(ABORT_TAG_SUBCAUSE, tag) ? ABORT_TAG_SUBCAUSE[tag] : undefined;
};

const ruleIncomplete: Rule = (f) => {
  if (f.completed !== undefined) return undefined;
  if (f.aborted !== undefined) {
    const a = f.aborted;
    const detail = `run-aborted causeClass=${a.causeClass}${a.reason ? ` reason=${a.reason}` : ""}${a.error ? ` error=${a.error}` : ""}`;
    if (a.reason === "timeout" || a.reason === "user-stop") {
      return { cause: ABORT_CAUSES[a.reason], subCause: a.causeClass, evidence: [ev1(a, detail)], needs: [] };
    }
    if (a.reason !== undefined) {
      // A stamped "guardrail" reason is the same fact the GuardrailViolationError tag derives below.
      return { cause: "aborted", subCause: a.reason === "guardrail" ? "guardrail-block" : a.reason, evidence: [ev1(a, detail)], needs: [] };
    }
    // No reason stamped, but the run-aborted sentinel exists: the run DID end,
    // so it is an abort, never `incomplete-trace`. The error tag names it when
    // it is one of the known ones; otherwise the cause class is all we have.
    const byTag = abortTagSubCause(a.error);
    if (byTag !== undefined) return { cause: "aborted", subCause: byTag, evidence: [ev1(a, detail)], needs: [] };
    return { cause: "aborted", subCause: a.causeClass, evidence: [ev1(a, detail)], needs: ["run-aborted.reason"] };
  }
  // A run paused at an approval or input gate: the next run-started under the
  // same runId resumes it (Cortex approve / answer). Not a failure and not a
  // crash (Cortex scan 2026-12-01: 41 of 47 incomplete-trace). The typed
  // run-paused event is authoritative; traces recorded before it existed fall
  // back to the last terminal_decision with authority `pause`.
  const p = f.paused;
  if (p !== undefined) {
    const what = p.toolName ?? p.interactionKind;
    return { cause: "paused", subCause: `awaiting-${p.gate}`, evidence: [ev1(p, `run-paused gate=${p.gate}${what !== undefined ? ` (${what})` : ""} iteration=${p.iteration}; the run waits for the user`)], needs: [] };
  }
  const td = f.terminalDecision;
  if (td !== undefined && str(metaOf(td), "authority") === "pause") {
    const by = str(metaOf(td), "terminatedBy") ?? td.reason;
    return { cause: "paused", subCause: by, evidence: [ev1(td, `terminal_decision authority=pause terminatedBy=${by}; no run-completed: the run waits for the user`)], needs: [] };
  }
  return { cause: "incomplete-trace", evidence: [], needs: ["run-aborted sentinel (run ended without run-completed or run-aborted)"] };
};

/**
 * A run-completed the user's stop ended (`terminatedBy=stop_requested`, or a
 * `terminal_status_override` with reason `user-stop`). The aborted path above
 * covers stops that write run-aborted; this one covers stops the runtime
 * finalized as a partial run (Cortex scan 2026-12-01: 10 `unexplained` runs).
 */
const ruleUserStopCompleted: Rule = (f) => {
  if (f.completed === undefined || f.isSuccess) return undefined;
  const byStop = f.terminatedBy === "stop_requested";
  const override = f.override?.reason === "user-stop" ? f.override : undefined;
  if (!byStop && override === undefined) return undefined;
  const evidence = [
    ...(byStop ? [ev1(f.completed, `run-completed terminatedBy=stop_requested status=${f.status ?? "?"}`)] : []),
    ...(override ? [ev1(override, "terminal_status_override reason=user-stop")] : []),
  ];
  return { cause: "user-stop", subCause: "stop-requested", evidence, needs: byStop && override ? [] : [byStop ? "terminal_status_override reason=user-stop" : "run-completed.terminatedBy=stop_requested"] };
};

const ruleProvider: Rule = (f) => {
  const td = f.terminalDecision;
  const isLlmError =
    f.terminatedBy === "llm_error" || str(metaOf(td), "authority") === "error" || f.completed?.outcome?.authority === "error";
  if (!isLlmError) return undefined;
  const errText = f.completed?.error ?? "";
  // `errorClass` fields (outcome / terminal_decision / in-band exchange error) hold
  // either a structural `LLMErrorClass` or an error `_tag`. Precedence: structural
  // class > message shape for a class no tag carried > tag > legacy text regex.
  const classes = [f.completed?.outcome?.errorClass, str(metaOf(td), "errorClass"), f.llmError?.errorClass]
    .filter((c): c is string => c !== undefined);
  const structural = classes.find((c) => subCauseOfClass(c) !== undefined);
  const tag = classes.find((c) => subCauseOfClass(c) === undefined);
  const errorClass = structural ?? tag;
  const text = `${errText} ${f.llmError?.message ?? ""}`;
  const byShape = UNTAGGED_CLASS_SHAPES.find(([re]) => re.test(text))?.[1];
  const byTag = tag !== undefined ? PROVIDER_CLASS_SUBCLASSES.find(([re]) => re.test(tag))?.[1] : undefined;
  const byText = PROVIDER_SUBCLASSES.find(([re]) => re.test(text))?.[1];
  const picked: readonly [string, string] | undefined =
    structural !== undefined ? [subCauseOfClass(structural)!, "errorClass"]
    : byShape !== undefined ? [byShape, "message shape"]
    : byTag !== undefined ? [byTag, "error tag"]
    : byText !== undefined ? [byText, "error text"]
    : undefined;
  const sub = picked?.[0];
  const subNote = picked !== undefined ? `; subCause from ${picked[1]}` : "";
  const evidence: CauseEvidence[] = [];
  if (td) evidence.push(ev1(td, `terminal_decision llm_error authority=${str(metaOf(td), "authority") ?? "?"}${f.completed ? "" : subNote}`));
  if (f.completed) evidence.push(ev1(f.completed, `error=${errText.slice(0, 120)}${errorClass !== undefined ? `; errorClass=${errorClass}` : ""}${subNote}`));
  if (sub === "output-budget-exhausted" && f.llmError !== undefined) {
    evidence.push(ev1(f.llmError.event, `last llm-exchange failed: ${f.llmError.message.slice(0, 120)}; output budget exhausted before any visible content`));
  }
  return {
    cause: "provider-error",
    ...(sub !== undefined ? { subCause: sub } : {}),
    evidence,
    // The terminal authority alone makes the CAUSE decisive; without it this is a snapshot fallback.
    needs: td === undefined ? ["terminal_decision.authority"] : [],
  };
};

/** The runtime's text for a failed strategy (`runtime/src/engine/strategy-failure.ts:describeStrategyFailure`). */
const STRATEGY_FAILURE = /^Strategy execution failed \(([^)]*)\)(?::\s*([\s\S]*))?$/;
/** Terminal authority a strategy-body failure records once the shared terminal mints it (conformance audit G2). */
const STRATEGY_ERROR_AUTHORITY = "strategy-error";

/**
 * The strategy body failed (it threw instead of reaching the terminal). Read
 * from `run-completed.error` (`Strategy execution failed (<strategy>): …`), or
 * from a `strategy-error` authority on the outcome or `terminal_decision`.
 * Runs a provider error ended (`terminatedBy=llm_error` or a recorded
 * `errorClass`) are left to `provider-error`; a body that failed on a model
 * call (`LLM call failed` in the message) is `provider-error`, probable. Sub-causes: `config-refused`
 * (no model call and no tokens: the strategy refused before any work),
 * `synthesis-failed` (the strategy's synthesis fallback failed), else `body-error`.
 */
const ruleStrategyError: Rule = (f) => {
  const c = f.completed;
  if (c === undefined || f.isSuccess) return undefined;
  if (f.terminatedBy === "llm_error") return undefined;
  const td = metaOf(f.terminalDecision);
  if (c.outcome?.errorClass !== undefined || str(td, "errorClass") !== undefined) return undefined;
  const m = STRATEGY_FAILURE.exec(c.error ?? "");
  const byAuthority = c.outcome?.authority === STRATEGY_ERROR_AUTHORITY || str(td, "authority") === STRATEGY_ERROR_AUTHORITY;
  if (m === null && !byAuthority) return undefined;
  const strategy = m?.[1];
  const message = m?.[2] ?? c.error ?? "";
  // The body failed on a model call (`Plan generation failed: LLM call failed: 429 ...`):
  // the provider error is the cause. Probable: no llm_error terminal recorded it.
  if (/\bLLM call failed\b/i.test(message)) {
    const sub = UNTAGGED_CLASS_SHAPES.find(([re]) => re.test(message))?.[1] ?? PROVIDER_SUBCLASSES.find(([re]) => re.test(message))?.[1];
    return {
      cause: "provider-error",
      ...(sub !== undefined ? { subCause: sub } : {}),
      evidence: [ev1(c, `strategy${strategy !== undefined ? ` ${strategy}` : ""} failed on a model call: ${message.slice(0, 160)}${sub !== undefined ? "; subCause from error text" : ""}`)],
      needs: ["terminal_decision.authority (llm_error)"],
    };
  }
  const modelCalls = f.ev.filter((e) => e.kind === "llm-exchange").length;
  const subCause =
    modelCalls === 0 && c.totalTokens === 0 ? "config-refused"
    : /synthesis/i.test(message) ? "synthesis-failed"
    : "body-error";
  const evidence: CauseEvidence[] = [
    ev1(c, `strategy${strategy !== undefined ? ` ${strategy}` : ""} failed: ${message.slice(0, 160)}${subCause === "config-refused" ? "; 0 llm-exchange, 0 tokens" : ""}`),
  ];
  if (byAuthority && f.terminalDecision !== undefined) evidence.push(ev1(f.terminalDecision, `terminal_decision authority=${str(td, "authority") ?? "?"}`));
  return { cause: "strategy-error", subCause, evidence, needs: [] };
};

const ruleSatisfiability: Rule = (f) => {
  const g = f.guards.find((x) => x.guard === "satisfiability-preflight");
  if (!g) return undefined;
  const origin = f.started?.origin;
  const utility = origin !== undefined && UTILITY_ORIGINS.has(origin);
  return {
    cause: "satisfiability-abstain",
    ...(utility ? { subCause: "utility-misroute" } : {}),
    evidence: [ev1(g, g.reason.slice(0, 120))],
    needs: f.started?.origin === undefined ? ["run-started.origin"] : [],
  };
};

const ruleMislabel: Rule = (f) => {
  if (f.completed === undefined) return undefined;
  const ev: CauseEvidence[] = [];
  const tdStatus = str(metaOf(f.terminalDecision), "status");
  if (f.isSuccess && f.deliverable?.outcome === "block") {
    ev.push(ev1(f.deliverable, `deliverable_decision=block but run-completed.status=success`));
  }
  // Outcome contradiction: the run-completed status and the reconciled outcome
  // (`outcome.success` / `outcome.status`) are derived once and must agree.
  const oc = f.completed.outcome;
  // A tolerated run (partial + substantive output) is an explained, intentional
  // divergence: the runtime stamps `tolerated`, so it is not a mislabel.
  if (oc !== undefined && f.status !== "cancelled" && oc.tolerated !== true) {
    const claimsOk = f.isSuccess;
    if (claimsOk && oc.success === false) {
      ev.push(ev1(f.completed, `run-completed.status=success vs run-completed.outcome.success=false`));
    } else if (claimsOk && (oc.status === "failed" || oc.status === "abstained" || oc.status === "partial")) {
      ev.push(ev1(f.completed, `run-completed.status=success vs run-completed.outcome.status=${oc.status}`));
    } else if (!claimsOk && oc.success === true) {
      ev.push(ev1(f.completed, `run-completed.status=${f.status} vs run-completed.outcome.success=true`));
    } else if (!claimsOk && oc.status === "completed") {
      ev.push(ev1(f.completed, `run-completed.status=${f.status} vs run-completed.outcome.status=completed`));
    }
  }
  // A capped pass's failed terminal the strategy answered past is explained (terminal-predicates.ts).
  if (f.isSuccess && tdStatus === "failed" && !acceptedAfterFailedPass(f.terminalDecision, f.completed, f.ev)) {
    ev.push(ev1(f.terminalDecision!, `terminal_decision.status=failed but run-completed.status=success`));
  }
  // A strategy-accepted terminal is consistent only when its finalStatus is the outcome's.
  const accepted = strategyAcceptedStatusConflict(f.terminalDecision, f.completed);
  if (accepted !== undefined) {
    ev.push(ev1(f.terminalDecision!, `terminal_decision authority=strategy-accepted finalStatus=${accepted.finalStatus} vs run-completed.outcome.status=${accepted.outcomeStatus}`));
  }
  const lastKernelVerdict = f.terminalVerdicts.at(-1);
  const abstained = f.terminatedBy === "abstained" || f.completed.outcome?.status === "abstained";
  if (
    f.status === "failure" && f.override === undefined && !abstained &&
    lastKernelVerdict !== undefined && !verdictRejected(lastKernelVerdict) && tdStatus === "done"
  ) {
    ev.push(ev1(lastKernelVerdict, `kernel verdict verified=true and terminal_decision=done, but run-completed.status=failure with no terminal_status_override`));
  }
  const veto = statusOverrideVeto(f);
  if (veto !== undefined) ev.push(...veto.evidence);
  if (ev.length === 0) return undefined;
  return {
    cause: "terminal-mislabel",
    ...(veto !== undefined ? { subCause: "status-override" } : {}),
    evidence: ev,
    needs: veto?.needs ?? [],
  };
};

/**
 * A `terminal_status_override` that failed an answer the terminal had verified
 * and accepted (conformance audit 2026-11-18, I3): the last `terminal_decision`
 * meant to deliver, the `deliverable_decision` for that terminal passed, and the
 * override, recorded after both with `labelsDisagree: true`, turned the run into
 * a failure. The iteration cap may have been reached on the way, but it did not
 * decide the status. A `contract-coverage` override is left to plan-posture-veto.
 */
function statusOverrideVeto(f: Facts): { evidence: CauseEvidence[]; needs: string[] } | undefined {
  const o = f.override, td = f.terminalDecision, d = f.deliverable;
  if (f.status !== "failure" || o === undefined || td === undefined || d === undefined) return undefined;
  if (o.reason === "contract-coverage") return undefined;
  const om = metaOf(o), tm = metaOf(td);
  if (om["labelsDisagree"] !== true || o.seq < td.seq || d.seq > td.seq) return undefined;
  // The deliverable decision must belong to the last terminal, not an earlier pass.
  if (f.guards.some((g) => g.guard === "terminal_decision" && g.seq > d.seq && g.seq < td.seq)) return undefined;
  const overrideDeliverable = rec(om, "deliverable");
  const accepted = d.outcome === "pass" && overrideDeliverable?.["outcome"] !== "block" && overrideDeliverable?.["accepted"] !== false;
  if (!accepted) return undefined;
  const intent = str(tm, "intent");
  const delivering = intent !== undefined ? intent === "deliver" : str(tm, "status") === "done";
  if (!delivering) return undefined;
  const outstanding = om["outstanding"];
  const outstandingText = Array.isArray(outstanding) && outstanding.length > 0 ? `; outstanding=${outstanding.slice(0, 3).map(String).join(",")}` : "";
  return {
    evidence: [
      ev1(d, `deliverable_decision=pass (${d.reason.slice(0, 40)})`),
      ev1(td, `terminal_decision ${intent !== undefined ? `intent=${intent}` : `status=${str(tm, "status") ?? "?"}`} finalStatus=${str(tm, "finalStatus") ?? "?"}`),
      ev1(o, `terminal_status_override reason=${o.reason} labelsDisagree=true: ${str(om, "terminalDecisionFinalStatus") ?? "?"} -> ${str(om, "finalStatus") ?? "?"}${outstandingText}`),
    ],
    needs: intent === undefined ? ["terminal_decision.intent"] : [],
  };
}

/** The exit gate's `metadata.outstanding` items (strings only); empty when absent. */
function outstandingOf(g: GuardFiredEvent): readonly string[] {
  const items = metaOf(g)["outstanding"];
  return Array.isArray(items) ? items.filter((i): i is string => typeof i === "string") : [];
}

/** The tools a `posture-applied` guard says the posture left callable; undefined when not recorded. */
function postureAllowedTools(posture: GuardFiredEvent): ReadonlySet<string> | undefined {
  const tools = metaOf(posture)["allowedTools"];
  return Array.isArray(tools) ? new Set(tools.filter((t): t is string => typeof t === "string")) : undefined;
}

/**
 * The first outstanding item that names (in backticks, as the exit gate writes tool
 * names) a tool the plan posture withheld: the requested write the posture forbids.
 * An item naming no tool ("write the final answer ...") is not one, so a run denied
 * only for a missing answer does not read as a posture veto (G7, report 2026-12-02).
 * Without a recorded allow-list nothing matches: no guess.
 */
function withheldToolItem(g: GuardFiredEvent, allowed: ReadonlySet<string> | undefined): string | undefined {
  if (allowed === undefined) return undefined;
  return outstandingOf(g).find((item) =>
    [...item.matchAll(/`([^`]+)`/g)].some((m) => {
      const name = m[1]!;
      return !allowed.has(name) && !allowed.has(name.replace(/^[^/]+\//, ""));
    }),
  );
}

const rulePlanPosture: Rule = (f) => {
  if (f.isSuccess) return undefined;
  const posture = f.guards.find((g) => g.guard === "posture-applied" && str(metaOf(g), "posture") === "plan");
  const o = f.override;
  // The give-up gate reading a plan-mode answer as an abstention is the same veto:
  // the posture withheld the tools, then the run was failed for not using them
  // (Cortex scan 2026-12-01: 4 `unexplained` runs).
  const giveUp = o?.reason === "give-up-gate" && metaOf(o)["abstained"] === true;
  // The exit gate refusing a plan-mode answer for work the posture withholds is the
  // same veto (small-model regression report 2026-12-02: a requested write left
  // open work, so the gate denied the presented plan and the run failed; the
  // attributor said model:never-engaged). Evidence: an exit-gate denial whose
  // outstanding item names a tool the posture withheld, and the override names the
  // gate verdict. A denial only for a missing answer is not this veto (G7).
  const allowed = posture !== undefined ? postureAllowedTools(posture) : undefined;
  const gateDenial = o?.reason === "gate-verdict"
    ? f.guards.find((g) => g.guard === "exit_gate" && g.outcome !== "pass" && withheldToolItem(g, allowed) !== undefined)
    : undefined;
  if (!posture || o === undefined || (o.reason !== "contract-coverage" && !giveUp && gateDenial === undefined)) return undefined;
  return {
    cause: "plan-posture-veto",
    ...(giveUp ? { subCause: "give-up-gate" } : gateDenial !== undefined ? { subCause: "exit-gate" } : {}),
    evidence: [
      ev1(posture, "plan posture restricted the tool surface"),
      ...(gateDenial !== undefined ? [ev1(gateDenial, `exit gate denied the answer; outstanding: ${withheldToolItem(gateDenial, allowed) ?? ""}`)] : []),
      ev1(o, `terminal_status_override reason=${o.reason}${giveUp ? " (abstained)" : ""}`),
    ],
    needs: [],
  };
};

const ruleThinkingRunaway: Rule = (f) => {
  if (f.isSuccess) return undefined;
  const byTerminator = f.terminatedBy === "thinking_runaway";
  if (!byTerminator && f.runawayGuard === undefined && f.runawaySignal === undefined) return undefined;
  const evidence: CauseEvidence[] = [];
  if (f.runawayGuard !== undefined) evidence.push(ev1(f.runawayGuard, `runaway_recovery blocked (${f.runawayGuard.reason}; exhausted=true)`));
  if (f.runawaySignal !== undefined) evidence.push(ev1(f.runawaySignal, `thinking-runaway signal blocked: ${f.runawaySignal.contentPreview.slice(0, 120)}`));
  const anchor = f.terminalDecision ?? f.completed;
  if (byTerminator && anchor !== undefined) evidence.push(ev1(anchor, `terminatedBy=thinking_runaway${f.completed?.error ? `; ${f.completed.error.slice(0, 120)}` : ""}`));
  return { cause: "stall-no-progress", subCause: "thinking-runaway", evidence, needs: [] };
};

const TERMINAL_EXCLUDED = /max_iterations|max-iterations|budget/;
const ruleNeverEngaged: Rule = (f) => {
  if (f.completed === undefined || f.realCalls > 0 || f.visibleReal.length === 0) return undefined;
  if (TERMINAL_EXCLUDED.test(f.terminatedBy ?? "")) return undefined;
  const c = f.contract;
  const demandsWork =
    c !== undefined &&
    (c.deliverables.length > 0 || c.requirements.some((r) => r.kind === "tool-coverage" || r.kind === "artifact-produced"));
  // A successful tool-free answer may be legitimate ("what tools do you have?"
  // is answered without calling any). A verifier reject is NOT corroboration: the
  // `output-not-fabricated-listed-entities` check rejects such honest answers too
  // (3 real-corpus false positives, 2026-11-03). Only a contract that demands tool
  // or artifact work, or a non-success outcome, makes zero calls a finding.
  if (f.isSuccess && !demandsWork) return undefined;
  const why = !f.isSuccess ? `status=${f.status}` : "contract demands tool/artifact work";
  const evidence: CauseEvidence[] = [];
  const surfaceEv = f.ev.find((e) => e.kind === "tool-surface-resolved");
  if (surfaceEv) evidence.push(ev1(surfaceEv, `${f.visibleReal.length} real tool(s) visible: ${f.visibleReal.slice(0, 4).join(",")}`));
  evidence.push(ev1(f.completed, `0 real tool calls; terminatedBy=${f.terminatedBy ?? "?"}; ${why}`));
  return { cause: "never-engaged", evidence, needs: f.terminalDecision === undefined ? ["terminal_decision.authority"] : [] };
};

const ruleToolProtocol: Rule = (f) => {
  if (f.isSuccess) return undefined;
  const sw = f.ev.find(
    (e): e is StrategySwitchedEvent => e.kind === "strategy-switched" && /consecutive-thoughts/.test(e.reason),
  );
  const unresolved = f.guards.find((g) => UNRESOLVED_TOOL_CALL_GUARD.test(g.guard)) ??
    // The terminal that named it, not the last guard: advisory records (e.g.
    // checklist-unresolved) are emitted after the terminal decision.
    (f.terminatedBy !== undefined && /tool_call_unresolved/.test(f.terminatedBy) ? (f.terminalDecision ?? f.guards.at(-1)) : undefined);
  if (!sw && !unresolved) return undefined;
  const evidence = [
    ...(sw ? [ev1(sw, `strategy-switched: ${sw.reason.slice(0, 100)}`)] : []),
    ...(unresolved ? [ev1(unresolved, `unresolved tool call: ${unresolved.guard}`)] : []),
  ];
  return { cause: "tool-protocol", evidence, needs: [] };
};

const argKey = (t: ToolCallEvent): string => `${t.toolName}:${JSON.stringify(t.args ?? null)}`;

/** Refusals of the shell command policy (`packages/tools/src/skills/shell-input-denial.ts`). */
const POLICY_DENIAL = /is not in the allowed commands list|outside the sandbox|is opt-in — add it to additionalCommands/;

const ruleToolFailure: Rule = (f) => {
  if (f.isSuccess) return undefined;
  const fails = f.realEnds.filter((t) => t.ok === false);
  const oks = f.realEnds.filter((t) => t.ok !== false);
  // An abstention after the command policy refused every real call: the agent
  // declined because the configured allowlist / sandbox forbids what the task
  // needs (Cortex scan 2026-12-01: 8 `unexplained` runs). Probable: a model that
  // picked a disallowed command over an allowed one owns that refusal.
  const abstained = f.completed?.outcome?.status === "abstained" || f.terminatedBy === "abstained";
  const denied = abstained && oks.length === 0 ? fails.find((t) => POLICY_DENIAL.test(t.error ?? String(t.result ?? ""))) : undefined;
  if (denied !== undefined) {
    return {
      cause: "tool-failure",
      subCause: "policy-denied",
      evidence: [ev1(denied, `${fails.length}/${f.realEnds.length} real tool calls ok:false; ${denied.toolName} refused by policy: ${(denied.error ?? String(denied.result ?? "")).slice(0, 120)}`)],
      needs: ["whether the task needed the refused command (the trace does not record which commands the task required)"],
    };
  }
  // A replaced call (the harness answered it; the tool never ran) says nothing
  // about the tool or its arguments, so the generic counts leave it out (P7
  // 2026-12-10: duplicate notices read as failing tools). The policy-denied
  // reading above keeps every real call, unchanged.
  const ran = f.realEnds.filter((t) => !isReplacedCall(t));
  const ranFails = ran.filter((t) => t.ok === false);
  const ranOks = ran.filter((t) => t.ok !== false);
  let ranRepeatedSame = false;
  for (let i = 1; i < ran.length; i++) {
    const a = ran[i - 1]!, b = ran[i]!;
    if (a.ok === false && b.ok === false && argKey(a) === argKey(b)) ranRepeatedSame = true;
  }
  if (!((ranFails.length >= 3 && ranOks.length === 0) || ranRepeatedSame)) return undefined;
  const first = ranFails[0]!;
  return {
    cause: "tool-failure",
    subCause: ranRepeatedSame ? "repeated-identical-call" : "all-calls-failed",
    evidence: [ev1(first, `${ranFails.length}/${ran.length} real tool calls that ran ok:false; first ${first.toolName}: ${(first.error ?? String(first.result ?? "")).slice(0, 100)}`)],
    needs: [],
  };
};

const ruleWrongToolArg: Rule = (f) => {
  if (f.isSuccess) return undefined;
  // Replaced calls excluded: a harness notice is neither the failure nor the later success.
  const ran = f.realEnds.filter((t) => !isReplacedCall(t));
  const firstFail = ran.find((t) => t.ok === false);
  if (!firstFail) return undefined;
  const later = ran.find((t) => t.seq > firstFail.seq && t.ok !== false && argKey(t) !== argKey(firstFail));
  if (!later) return undefined;
  return {
    cause: "wrong-tool-arg",
    evidence: [ev1(firstFail, `first failure ${firstFail.toolName}`), ev1(later, `later success ${later.toolName} with different tool/args`)],
    needs: [],
  };
};

const ruleHarnessFallbackAfterWork: Rule = (f) => {
  // The guard that ENDED the run, read from the exit gate's decision: a denied
  // (deny-once) proposal is not a run end, even where a pre-2026-11-06 trace
  // labelled it `terminate` (guard-run-end.ts).
  // `low_delta_guard` (no new tokens for N loops) is a stall stop too (Cortex scan 2026-12-01).
  const ends = runEndingGuardEvents(f.guards, ["stall_deliverable", "low_delta_guard", "loop_resolution"]);
  const stall = ends.find((g) => g.guard === "stall_deliverable" || g.guard === "low_delta_guard");
  const loop = ends.find((g) => g.guard === "loop_resolution");
  const ender = stall ?? loop;
  if (!ender) return undefined;
  const m = metaOf(ender);
  const artifacts = stall ? num(m, "totalArtifacts") ?? num(m, "artifactsAvailable") : num(m, "loopArtifactCount");
  const earlierDelta = f.assessments.some((a) => a.iter <= ender.iter && a.evidenceDelta > 0);
  const workDone = (artifacts ?? 0) > 0 || earlierDelta;
  const g = guardEvidence(ender);
  const detail = `${g.text}${artifacts !== undefined ? `; artifacts=${artifacts}` : ""}`;
  if (loop && !stall) {
    if (!workDone) return undefined;
    return { cause: "loop-after-work", evidence: [ev1(ender, detail)], needs: g.hasCounter ? [] : ["guard evidence {counter,observed,threshold}"] };
  }
  return {
    cause: workDone ? "stall-after-work" : "stall-no-progress",
    evidence: [ev1(ender, detail)],
    needs: g.hasCounter ? [] : ["guard evidence {counter,observed,threshold}"],
  };
};

const ruleBookkeeping: Rule = (f) => {
  if (f.isSuccess) return undefined;
  const total = f.metaCalls + f.realCalls;
  if (total < 3 || f.metaCalls / total < 0.6) return undefined;
  if (!/max_iterations|max-iterations|low_delta|switch|loop/.test(f.terminatedBy ?? "")) return undefined;
  const anchor = f.completed ?? f.ev.at(-1)!;
  return {
    cause: "bookkeeping-loop",
    evidence: [ev1(anchor, `${f.metaCalls}/${total} tool calls were meta-tools; terminatedBy=${f.terminatedBy}`)],
    needs: [],
  };
};

/** Block reasons that veto harness-authored text (the handoff synthesis), not the model's answer. */
const HARNESS_TEXT_VETO = /^(?:output-is-model-authored|handoff-synthesis)\b/;

const ruleVerifierReject: Rule = (f) => {
  if (f.isSuccess || f.deliverable?.outcome !== "block") return undefined;
  // A harness stop (iteration cap, early stop near it) handed the run to the
  // harness's own synthesis, and the gate refused that text: the stop ended the
  // run, the veto judged the fallback (Cortex scan 2026-12-01: 5 runs). Only a
  // block on harness-authored text defers: since 229896252 `exit_gate` still
  // records `handoff` (handoffSynthesis:false), so a handoff on an earlier turn
  // can co-occur with a veto of the model's own answer, which stays its own.
  const handoff = f.guards.find((g) => g.guard === "exit_gate" && str(metaOf(g), "gateDecision") === "handoff");
  const stop = handoff !== undefined && HARNESS_TEXT_VETO.test(f.deliverable.reason) ? ruleBudgetCap(f) : undefined;
  if (stop !== undefined) {
    return { ...stop, evidence: [...stop.evidence, ev1(f.deliverable, `then deliverable_decision=block on the handoff: ${f.deliverable.reason.slice(0, 80)}`)] };
  }
  const failing = f.terminalVerdicts.flatMap((v) => v.checks.filter(checkFailed).map((c) => c.name)).slice(0, 3);
  return {
    cause: "verifier-reject",
    subCause: f.realCalls === 0 ? "no-tool-evidence" : "tool-evidence-present",
    evidence: [ev1(f.deliverable, `deliverable_decision=block: ${f.deliverable.reason.slice(0, 100)}${failing.length ? `; failing checks: ${failing.join(",")}` : ""}`)],
    needs: [],
  };
};

/**
 * A token / cost budget stop (`budget_exceeded`, `budget_terminal`,
 * `budget-limit:<tokens|cost>:…`, or terminal authority `budget`), as opposed
 * to the iteration cap. The limit that tripped comes from the terminator
 * (`budget-limit:tokens:…`) or the arbitrator's error text (`budget-signal.ts`:
 * `tokens N ≥ tokenLimit M`, `cost $X ≥ costLimit $Y`); `spend-budget` when
 * neither names it.
 */
function spendBudgetSubCause(f: Facts): string | undefined {
  const by = f.terminatedBy ?? "";
  const spend = /^(budget_exceeded|budget_terminal|budget-limit:)/.test(by) || str(metaOf(f.terminalDecision), "authority") === "budget";
  if (!spend) return undefined;
  const err = f.completed?.error ?? "";
  const tokens = /\btokenLimit\b/.test(err) || by.startsWith("budget-limit:tokens");
  const cost = /\bcostLimit\b/.test(err) || by.startsWith("budget-limit:cost");
  return tokens && cost ? "token-and-cost-budget" : tokens ? "token-budget" : cost ? "cost-budget" : "spend-budget";
}

const ruleBudgetCap: Rule = (f) => {
  if (f.isSuccess) return undefined;
  const spend = spendBudgetSubCause(f);
  if (spend !== undefined) {
    const anchor = f.terminalDecision ?? f.completed ?? f.ev.at(-1)!;
    return {
      cause: "budget-cap",
      subCause: spend,
      evidence: [ev1(anchor, `terminatedBy=${f.terminatedBy ?? "?"}${f.completed?.error ? `; ${f.completed.error.slice(0, 120)}` : ""}`)],
      needs: [],
    };
  }
  const cap = rec(metaOf(f.terminalDecision), "iterationCap");
  const capped = cap !== undefined && cap["capped"] === true;
  const observed = cap ? num(cap, "observed") : undefined;
  const threshold = cap ? num(cap, "threshold") : undefined;
  const nearCap = observed !== undefined && threshold !== undefined && observed >= threshold - 1;
  const byReason = /max_iterations|max-iterations|budget/.test(f.terminatedBy ?? "");
  // An abstained, uncapped run that merely sat near the cap was ended by the
  // model giving up, not by the iteration budget.
  const abstainedUncapped = !capped && (f.terminatedBy === "abstained" || f.completed?.outcome?.status === "abstained");
  const earlyStop = f.guards.some((g) => g.guard === "dispatcher_early_stop") && nearCap && !abstainedUncapped;
  if (!capped && !byReason && !earlyStop) return undefined;
  const last2 = f.assessments.slice(-2);
  const progressing = last2.some((a) => a.evidenceDelta > 0);
  const needs: string[] = [];
  if (cap === undefined) needs.push("terminal_decision.iterationCap {counter,observed,threshold}");
  if (last2.length === 0) needs.push("assessment events");
  const anchor = f.terminalDecision ?? f.completed ?? f.ev.at(-1)!;
  return {
    cause: "budget-cap",
    subCause: last2.length === 0 ? "unknown-progress" : progressing ? "cap-cutoff" : "no-progress-at-cap",
    evidence: [ev1(anchor, `terminatedBy=${f.terminatedBy ?? "?"}${cap ? `; iteration ${observed}/${threshold} capped=${String(capped)}` : ""}; last-2 evidenceDelta>0=${String(progressing)}`)],
    needs,
  };
};

const RULES: readonly Rule[] = [
  ruleDirectChat, ruleIncomplete, ruleUserStopCompleted, ruleStrategyError, ruleProvider, ruleSatisfiability, ruleMislabel, rulePlanPosture, ruleThinkingRunaway, ruleNeverEngaged,
  ruleToolProtocol, ruleHarnessFallbackAfterWork, ruleToolFailure, ruleWrongToolArg,
  ruleBookkeeping, ruleVerifierReject, ruleBudgetCap,
];

/**
 * A success whose own verifier check failed or whose deliverable was accepted
 * only via `advisory-softfail`. Not a failure and not clean: the label states
 * the fact (a check failed, the gate let it through) and never claims the
 * answer is wrong (the trace cannot separate fabrication from a false positive).
 */
function successWarning(f: Facts): { subCause: string; authoritative: boolean; evidence: CauseEvidence[] } | undefined {
  const c = f.completed;
  if (c === undefined) return undefined;
  const failed = c.outcome?.verifierVerdict?.failedChecks ?? [];
  const decisionReason = f.deliverable?.reason ?? c.outcome?.deliverable?.reason ?? "";
  const soft = /advisory-softfail/.test(decisionReason);
  if (failed.length === 0 && !soft) return undefined;
  const evidence: CauseEvidence[] = [];
  if (failed.length > 0) evidence.push(ev1(c, `run-completed.outcome.verifierVerdict.failedChecks=${failed.slice(0, 3).join(",")}`));
  const gateEv = f.deliverable ?? c;
  if (soft) evidence.push(ev1(gateEv, `deliverable_decision=${f.deliverable?.outcome ?? c.outcome?.deliverable?.outcome ?? "?"} (${decisionReason.slice(0, 60)}): accepted despite a failing check`));
  const failing = f.terminalVerdicts.filter(verdictRejected).flatMap((v) => v.checks.filter(checkFailed).map((k) => k.name));
  if (failed.length === 0 && failing.length > 0) evidence.push(ev1(f.terminalVerdicts.at(-1)!, `kernel verdict failing checks: ${failing.slice(0, 3).join(",")}`));
  return { subCause: failed[0] ?? failing[0] ?? "advisory-softfail", authoritative: failed.length > 0, evidence };
}

/**
 * A success with zero real tool calls (events and ledger) whose current turn
 * asked for a named tool that never ran (`tool-claim.ts`). Warning only: the
 * trace has no registry of the run's tools, so the name is read from the task.
 */
function toolClaimWarning(f: Facts): { evidence: CauseEvidence[] } | undefined {
  const c = f.completed;
  if (c === undefined || f.started === undefined || f.realCalls > 0) return undefined;
  const claimed = uncalledClaimedTools(f.started.task, f.contract?.currentTurn?.offset ?? 0, c.output ?? "", new Set(f.toolEnds.map((t) => t.toolName)));
  if (claimed.length === 0) return undefined;
  return {
    evidence: [
      ev1(f.started, `the task asks for ${claimed.join(", ")} by name`),
      ev1(c, `status=success with 0 real tool calls: ${claimed.join(", ")} never ran`),
    ],
  };
}

/**
 * A clean-ending run whose deterministic grader failed (`eval-graded.passed`
 * is false). Called only from the success residual, so every process-failure
 * rule above has already had its chance. A passing grade returns `undefined`.
 * The grade is an external, deterministic verdict on the answer, so the label
 * is decisive; `subCause` is the first failed check (when the grader names any).
 */
function wrongAnswer(f: Facts, warnEvidence: readonly CauseEvidence[]): { subCause?: string; evidence: CauseEvidence[] } | undefined {
  const g = f.grade;
  if (g === undefined || g.passed) return undefined;
  const failed = g.checks.filter((c) => !c.passed).map((c) => c.name);
  const evidence: CauseEvidence[] = [
    ev1(g, `eval-graded ${g.grader}: score=${g.score.toFixed(3)}${g.threshold !== undefined ? `/${g.threshold}` : ""} passed=false${failed.length > 0 ? `; failed checks: ${failed.slice(0, 3).join(", ")}${failed.length > 3 ? ` (+${failed.length - 3})` : ""}` : ""}`),
    ...warnEvidence,
  ];
  return { ...(failed[0] !== undefined ? { subCause: failed[0] } : {}), evidence };
}

/**
 * Classify why a run ended the way it did, from trace events only.
 *
 * Pure and deterministic: ordered predicates, first match wins. Returns
 * `confidence: "insufficient-trace"` (cause `undetermined`) instead of
 * guessing when a trace lacks the terminal signals. Reads model text only for
 * the warning-level tool-claim check (see the honesty rules above).
 *
 * @param trace A loaded trace. When several runs share its runId, the last
 *   run is classified (see {@link CauseAnalysis.runSegment}).
 * @returns The cause, confidence, supporting evidence and the signals whose
 *   absence kept the verdict from being decisive.
 */
export function analyzeCause(trace: Trace): CauseAnalysis {
  const seg = lastRunSegment(trace);
  const f = gatherFacts(seg.trace);
  const authority = f.completed?.outcome?.authority ?? str(metaOf(f.terminalDecision), "authority");
  const kernelAuthority = f.completed?.outcome?.kernelAuthority;
  const outcomeStatus = f.status ?? (f.aborted ? "aborted" : ruleDirectChat(f) ? "direct-chat" : "unknown");
  const common = {
    runId: trace.runId,
    ...(seg.count > 1 ? { runSegment: { index: seg.count, count: seg.count } } : {}),
    ...(authority !== undefined ? { authority } : {}),
    ...(kernelAuthority !== undefined ? { kernelAuthority } : {}),
    outcomeStatus,
  };

  for (const rule of RULES) {
    const v = rule(f);
    if (!v) continue;
    return {
      ...common,
      cause: v.cause,
      ...(v.subCause !== undefined ? { subCause: v.subCause } : {}),
      confidence: v.needs.length === 0 ? "decisive" : "probable",
      evidence: v.evidence,
      missing: v.needs,
    };
  }

  // Residual. Needs a terminal signal to claim anything.
  if (f.completed === undefined) {
    return { ...common, cause: "undetermined", confidence: "insufficient-trace", evidence: [], missing: ["run-completed"] };
  }
  const missing: string[] = [];
  if (f.terminalDecision === undefined) missing.push("terminal_decision.authority");
  if (f.completed.outcome === undefined) missing.push("run-completed.outcome");
  if (f.isSuccess) {
    const accepted = f.deliverable?.outcome === "pass";
    if (!accepted && f.deliverable === undefined) missing.push("deliverable_decision");
    // The kernel verifier rejected yet the run succeeded: cannot tell true
    // fabrication from a false positive without the evidence set (audit rank 5).
    if (f.terminalVerdicts.some(verdictRejected)) missing.push("verifier evidence set {inspectedChars, matchedValue} (audit rank 5)");
    const ungrounded = ungroundedSuccess({ ...f, isMeta, utility: UTILITY_ORIGINS.has(f.started?.origin ?? "") });
    if (ungrounded) return { ...common, ...ungrounded };
    const warn = successWarning(f);
    const wrong = wrongAnswer(f, warn?.evidence ?? []);
    if (wrong) {
      return { ...common, cause: "wrong-answer", subCause: wrong.subCause, confidence: "decisive", evidence: wrong.evidence, missing: [] };
    }
    if (warn) {
      return {
        ...common,
        cause: "success-with-warning",
        subCause: warn.subCause,
        confidence: warn.authoritative ? "decisive" : "probable",
        evidence: warn.evidence,
        missing: warn.authoritative ? [] : ["run-completed.outcome.verifierVerdict"],
      };
    }
    const claim = toolClaimWarning(f);
    if (claim) {
      return {
        ...common,
        cause: "success-with-warning",
        subCause: "tool-claim-without-call",
        confidence: "probable",
        evidence: claim.evidence,
        missing: ["a tool-surface-resolved entry for registered tools the builtins opt-in dropped (the trace has no tool registry, so the name comes from the task text)"],
      };
    }
    // Shipped as success, but the reconciled outcome says the work is partial
    // (`outcome.success=false`, `tolerated`): attribution counts it failed, so it is not `none`.
    const oc = f.completed.outcome;
    if (oc?.success === false && oc.tolerated === true) {
      return {
        ...common,
        cause: "success-with-warning",
        subCause: "tolerated-partial",
        confidence: "decisive",
        evidence: [ev1(f.completed, `status=success, outcome.status=${oc.status ?? "?"} success=false tolerated (${oc.toleratedBy ?? "?"})`)],
        missing: [],
      };
    }
    return {
      ...common,
      cause: "none",
      confidence: missing.length === 0 ? "decisive" : "probable",
      evidence: [ev1(f.completed, `status=success terminatedBy=${f.terminatedBy ?? "?"}${f.deliverable ? `; deliverable_decision=${f.deliverable.outcome} (${f.deliverable.reason.slice(0, 40)})` : ""}`)],
      missing,
    };
  }
  if (f.terminalDecision === undefined) {
    return { ...common, cause: "undetermined", confidence: "insufficient-trace", evidence: [ev1(f.completed, `status=${f.status} terminatedBy=${f.terminatedBy ?? "?"}`)], missing };
  }
  return {
    ...common,
    cause: "unexplained",
    confidence: "probable",
    evidence: [ev1(f.completed, `status=${f.status} terminatedBy=${f.terminatedBy ?? "?"}; no rule matched (candidate model-incapable — needs cohort comparison)`)],
    missing: ["cohort comparison set (model-incapable)"],
  };
}

/** One-line human rendering of a {@link CauseAnalysis}. */
export function renderCause(c: CauseAnalysis): string {
  const L: string[] = [];
  L.push(`${c.runId}: cause=${c.cause}${c.subCause ? `/${c.subCause}` : ""} confidence=${c.confidence} status=${c.outcomeStatus}${c.authority ? ` authority=${c.authority}` : ""}`);
  if (c.runSegment !== undefined) L.push(`  note      ${runSegmentNote(c.runSegment)}`);
  for (const e of c.evidence) L.push(`  evidence  ${e.eventKind}#${e.seq}  ${e.detail}`);
  if (c.missing.length > 0) L.push(`  missing   ${c.missing.join("; ")}`);
  return L.join("\n");
}

/**
 * One line naming which of the runs that share a runId a report covers.
 *
 * @param s The run's position (`CauseAnalysis.runSegment`).
 */
export function runSegmentNote(s: RunSegmentRef): string {
  return `${s.count} runs share this runId; this is run ${s.index} of ${s.count}${s.index === s.count ? " (the last)" : ""}`;
}

/**
 * Classify one run of a multi-run trace file and record its position.
 *
 * @param segment One element of `runSegments(trace)`.
 * @param ref Its 1-based position and the file's run count.
 */
export function withRunSegment(segment: Trace, ref: RunSegmentRef): CauseAnalysis {
  const a = analyzeCause(segment);
  return ref.count > 1 ? { ...a, runSegment: ref } : a;
}

/** Cohort tally of causes across many runs (audit rule 13 cohort mode). */
export interface CauseTally {
  /** Runs tallied. Direct-chat traces are not runs and are excluded (see `notRuns`). */
  readonly total: number;
  readonly byCause: Readonly<Record<string, number>>;
  readonly byConfidence: Readonly<Record<CauseConfidence, number>>;
  /** `cause|outcomeStatus` → count, so a cause on successful runs is distinguishable. */
  readonly byCauseAndStatus: Readonly<Record<string, number>>;
  /** `direct-chat` traces skipped (no run lifecycle by design). */
  readonly notRuns: number;
}

/**
 * Tally {@link CauseAnalysis} results across a cohort. `direct-chat` results
 * are counted in `notRuns` only.
 *
 * @param analyses One analysis per run.
 * @returns Counts by cause, by confidence, and by cause x outcome status.
 */
export function tallyCauses(analyses: readonly CauseAnalysis[]): CauseTally {
  const byCause: Record<string, number> = {};
  const byCauseAndStatus: Record<string, number> = {};
  const byConfidence: Record<CauseConfidence, number> = { decisive: 0, probable: 0, "insufficient-trace": 0 };
  let notRuns = 0;
  let total = 0;
  for (const a of analyses) {
    if (a.cause === "direct-chat") { notRuns += 1; continue; }
    total += 1;
    byCause[a.cause] = (byCause[a.cause] ?? 0) + 1;
    const k = `${a.cause}|${a.outcomeStatus}`;
    byCauseAndStatus[k] = (byCauseAndStatus[k] ?? 0) + 1;
    byConfidence[a.confidence] += 1;
  }
  return { total, byCause, byConfidence, byCauseAndStatus, notRuns };
}
