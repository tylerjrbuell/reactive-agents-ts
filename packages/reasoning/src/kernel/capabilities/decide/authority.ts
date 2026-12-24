// File: src/kernel/capabilities/decide/authority.ts
//
// AuthorityClass — the precedence law of the harness control plane (north-star
// spec 2026-07-11 §3, gap row 3). Every control actor (termination evaluator,
// harness signal, gate redirect, guard fire, strategy switch) carries a typed
// authority class so the kernel can enforce ONE rule structurally:
//
//   Deterministic fact  → LAW. May override the model.
//   Model-grade judgment → may override an equal-or-weaker signal.
//   Lexical/statistical  → ADVISORY ONLY. NEVER the final termination authority.
//
// The minimum honest slice (this module + arbitrator wiring): the two lexical
// terminators identified in spec §1a — content-stability (Levenshtein) and the
// final-answer regex — are annotated lexical, and on a contract-bearing run
// they are structurally prevented from terminating around the terminal gate
// (they become candidate-answer PROPOSALS routed THROUGH it). See
// `contractCoverageProposal` in arbitrator.ts. Other actors are annotated where
// cheap so every intervention on the receipt (§5b) can name its authority.

/** The three authority classes of the override rule (spec §3 table). */
export type AuthorityClass = "deterministic" | "model-grade" | "lexical";

/**
 * Actor name → authority class. Keys are the stable actor identifiers used by
 * termination evaluators (`TerminationSignalEvaluator.name`), harness-signal
 * emitters, and gate redirects. Unknown actors default to `model-grade` — the
 * conservative middle: an unclassified actor is neither granted deterministic
 * law nor stripped of all authority, so a forgotten annotation cannot silently
 * promote a heuristic to law NOR silently mute a real signal.
 */
const AUTHORITY_BY_ACTOR: Readonly<Record<string, AuthorityClass>> = {
  // ── Lexical / statistical heuristics (spec §3: NEVER override) ─────────────
  ContentStability: "lexical", // normalized Levenshtein of consecutive thoughts
  FinalAnswerRegex: "lexical", // "FINAL ANSWER:" prefix detection
  EntropyConvergence: "lexical", // entropy-derivative statistical proxy
  "content-stability": "lexical",
  "final-answer-regex": "lexical",
  // W-Q intervention actors (task #54). Classified by the EVIDENCE that drives
  // each signal, matching the grounding-redirect convention (a deterministic
  // FACT is deterministic even when delivered as advisory steering).
  "pace-triage": "lexical", // burn-ratio statistical band → advisory steer
  "stall-deliverable": "lexical", // consecutive-stall statistical counter → guard fire

  // ── Model-grade judgments (may override equal-or-weaker) ───────────────────
  LLMEndTurn: "model-grade", // the model chose to stop
  ReactiveControllerEarlyStop: "model-grade",
  ControllerSignalVeto: "model-grade",
  "reflect-verdict": "model-grade",
  "strategy-switch": "model-grade",

  // ── Deterministic facts (law — enforced at the boundary) ───────────────────
  PendingToolCall: "deterministic",
  budget: "deterministic",
  "terminal-gate:coverage": "deterministic", // contract requirement satisfaction
  "terminal-gate:grounding": "deterministic", // substantive tool-call presence
  "post-condition-steer": "deterministic",
  "grounding-redirect": "deterministic",
  "budget-exceeded": "deterministic",
  // W-Q intervention actors (task #54) — each keyed on a deterministic fact.
  "repeated-identical-failure": "deterministic", // exact (tool,errorClass) repeat
  "recovery-steering": "deterministic", // unresolved tool failure the run must resolve
  "required-tool-nudge": "deterministic", // a contract-required tool was not called
  "loop-missing-tools": "deterministic", // loop detected with required tools still missing
  "loop-stop-resume": "deterministic", // a recorded loop stop was continued (loop/loop-stop.ts)
  "loop-guidance": "deterministic", // a loop pattern's counter tripped (graduated warning, runner-helpers/loop-guidance.ts)
  "tool-surface:forbidden-deny": "deterministic", // contract deny-list removed a tool
  "tool-surface:gate-narrow": "deterministic", // required-tools gate narrowed the FC surface
  "fabrication-guard": "deterministic", // fabricated-measurement check rejected the output
  "exit-gate": "deterministic", // outstanding contract items / stale answer at a proposed exit
  "pending-batch": "deterministic", // the run ended with model tool calls that never ran
  "unread-results-synthesis": "deterministic", // the answering pass ended with tool results no think read (strategies/substrate/unread-results.ts)
  "todo-wrap-up": "deterministic", // todo rows still open at the model's final answer (one turn, todo-wrap-up.ts)
  "plan-budget": "deterministic", // the iteration budget was sized from the seeded plan at run start (plan-budget.ts)
  "bookkeeping-refund": "deterministic", // a todo-only round on a seeded plan run did not count against maxIterations (iterate-bookkeeping-refund-seam.ts)
  "act-or-answer": "deterministic", // no-call turn while required tools / tool conditions are outstanding
  "model-escalation": "deterministic", // the run moved to a stronger model on a concrete distress signal (loop/model-escalation-seam.ts)
  "input-prefetch": "deterministic", // the harness read a task-named existing input before the first model call (act/input-prefetch.ts)
};

/** Resolve an actor's authority class (default `model-grade` — see above). */
export function authorityOf(actor: string): AuthorityClass {
  return AUTHORITY_BY_ACTOR[actor] ?? "model-grade";
}

/** True iff the actor is a lexical/statistical heuristic (spec §3 bottom row). */
export function isLexicalAuthority(actor: string): boolean {
  return authorityOf(actor) === "lexical";
}
