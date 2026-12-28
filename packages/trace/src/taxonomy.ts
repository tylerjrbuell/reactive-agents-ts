// packages/trace/src/taxonomy.ts
//
// The one failure taxonomy for recorded runs (Plan 9, advisor item 7).
//
// Two classifiers read a trace: `analyzeCause` (cause.ts) says HOW a run ended,
// `attributeFailure` (attribution.ts) says WHO is at fault. They used to keep
// separate vocabularies, so a run `cause` explained (an abort, a provider
// error, a model that never called a tool) still read `unattributed`. This
// module is the single vocabulary both share: every attribution reason is
// `<owner>:<id>`, and every failure cause maps to exactly one reason through
// {@link CAUSE_ATTRIBUTION}. `rax-diagnose attribute`, `rax-diagnose cause` and
// the H3 verdict all read reasons from here.
//
// Owners:
//   harness      the harness configuration or a harness mechanism caused it
//   model        the model did the wrong thing with what the harness gave it
//   environment  outside both: provider fault, abort/timeout, a user budget,
//                a tool that itself failed (a tool refusing the model's content is
//                not: see attribution-refusal.ts)
//   unattributed the trace cannot prove a side (`missing` says what would)
//
// Attribution rules (attribution.ts) run first and are more specific; the
// cause mapping is the fallback when no rule fires, and is reported as
// `probable` (an ownership mapping, not a turn-level proof).

import type { FailureCause } from "./cause.js";

/** Who the trace says is at fault for a failed run. */
export type AttributionVerdict = "harness" | "model" | "environment" | "unattributed" | "not-failed";

/**
 * Reasons the turn-level rules (attribution.ts, attribution-rules.ts,
 * attribution-decline.ts, attribution-guidance.ts, attribution-forcing.ts,
 * attribution-refusal.ts, attribution-literal-newlines.ts) return, listed in
 * rule order (first match wins; `harness:refusal-counted-as-repeat` also runs
 * last, in its probable mode). The runtime list the {@link AttributionReason}
 * type is derived from, so the docs Reasons table (`reference/cli.md`) is
 * pinned against it.
 */
export const TURN_LEVEL_REASONS = [
  "harness:false-veto",
  "environment:offline-tool-unavailable",
  "harness:honest-decline-mislabeled",
  "model:fabrication-vetoed",
  "harness:tool-surface",
  "harness:answer-turn-tool-call",
  "harness:tool-not-offered",
  "harness:contradictory-guidance",
  "harness:subpass-abstained",
  "harness:tool-call-dropped",
  "harness:refusal-counted-as-repeat",
  "harness:refused-repairable",
  "harness:misleading-refusal",
  "model:invalid-content",
  "harness:unrepaired-content",
  "harness:tool-call-corrupted",
  "harness:plan-fanout-blob",
  "harness:premature-stop",
  "harness:completeness-blind",
  "harness:offer-accepted-as-done",
  "harness:evidence-withheld",
  "harness:evidence-truncated",
  "harness:evidence-missing",
  "harness:misleading-guidance",
  "harness:forcing-unused",
  "model:ignored-guidance",
  "model:evidence-not-gathered",
  "model:had-evidence-wrong-output",
] as const;

/** A reason a turn-level attribution rule returns. */
export type TurnLevelReason = (typeof TURN_LEVEL_REASONS)[number];

/** Closed set of attribution reasons. The prefix names the {@link AttributionVerdict}. */
export type AttributionReason =
  | TurnLevelReason
  // Cause-derived (CAUSE_ATTRIBUTION).
  | "harness:terminal-mislabel"
  | "harness:plan-posture-veto"
  | "harness:stall-after-work"
  | "harness:loop-after-work"
  | "harness:strategy-error"
  | "harness:ungrounded-success"
  | "harness:output-budget-exhausted"
  | "model:never-engaged"
  | "model:tool-protocol"
  | "model:wrong-tool-arg"
  | "model:stall-no-progress"
  | "model:bookkeeping-loop"
  | "environment:run-aborted"
  | "environment:provider-error"
  | "environment:budget-cap"
  | "environment:tool-failure"
  | "unattributed"
  | "not-failed";

/**
 * Owner of each failure cause, as an attribution reason. Causes whose owner
 * the trace cannot settle without a grader map to `unattributed`:
 * a satisfiability abstain may be right, a verifier reject may be a correct
 * veto, and `unexplained` / `undetermined` are residuals by definition.
 */
export const CAUSE_ATTRIBUTION: Readonly<Record<FailureCause, AttributionReason>> = {
  "direct-chat": "unattributed",
  timeout: "environment:run-aborted",
  "user-stop": "environment:run-aborted",
  aborted: "environment:run-aborted",
  // Waiting at an approval or input gate: the run has not ended, so it has not failed.
  paused: "not-failed",
  // No run-completed and no run-aborted: a killed process and a harness crash look the same.
  "incomplete-trace": "unattributed",
  "provider-error": "environment:provider-error",
  // A strategy body that throws or refuses the run's configuration is the
  // framework's fault (owner decision 2026-11-19; conformance audit 2026-11-18, I1).
  // A body that failed on a model call is classified provider-error by cause.ts
  // before it reaches this entry.
  "strategy-error": "harness:strategy-error",
  "satisfiability-abstain": "unattributed",
  "terminal-mislabel": "harness:terminal-mislabel",
  "plan-posture-veto": "harness:plan-posture-veto",
  "never-engaged": "model:never-engaged",
  "tool-protocol": "model:tool-protocol",
  "tool-failure": "environment:tool-failure",
  "wrong-tool-arg": "model:wrong-tool-arg",
  "stall-after-work": "harness:stall-after-work",
  "stall-no-progress": "model:stall-no-progress",
  "loop-after-work": "harness:loop-after-work",
  "bookkeeping-loop": "model:bookkeeping-loop",
  "verifier-reject": "unattributed",
  "budget-cap": "environment:budget-cap",
  unexplained: "unattributed",
  // A graded wrong answer is the model's only when its turn held the evidence:
  // that is the turn-level rule model:had-evidence-wrong-output, not this map.
  "wrong-answer": "unattributed",
  // A success the run's own tool results contradict: the harness accepted a
  // change that never landed (the action-grounding gate is opt-in, off by default).
  "ungrounded-success": "harness:ungrounded-success",
  "success-with-warning": "unattributed",
  none: "unattributed",
  undetermined: "unattributed",
};

/**
 * `<cause>/<subCause>` pairs whose owner differs from the cause-level owner in
 * {@link CAUSE_ATTRIBUTION}. `provider-error/output-budget-exhausted`: the
 * provider worked as asked; the output limit was a harness choice (raised once
 * by the kernel's recovery, then spent), so the harness owns it.
 */
export const SUBCAUSE_ATTRIBUTION: Readonly<Record<string, AttributionReason>> = {
  "provider-error/output-budget-exhausted": "harness:output-budget-exhausted",
};

/** The owner a reason names. */
export const verdictOf = (r: AttributionReason): AttributionVerdict => {
  if (r === "not-failed") return "not-failed";
  const owner = r.split(":", 1)[0];
  return owner === "harness" || owner === "model" || owner === "environment" ? owner : "unattributed";
};
