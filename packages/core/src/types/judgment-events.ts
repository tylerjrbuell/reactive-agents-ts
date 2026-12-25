/**
 * Judgment primitive events (`@reactive-agents/judgment`).
 * These are added to the AgentEvent union in event-bus.ts.
 *
 * Observability for the typed judgment layer (Choice/Score/Noul over a
 * `JudgmentBackend`, e.g. TypeSafe/Jev): every `JudgmentService.ask()` call
 * emits `JudgmentEvaluated` on success and `JudgmentFailed` on any backend
 * error, at the `site` naming which consumer made the call ("strategy-
 * selection", "task-comprehension", "guardrail-battery", "eval:relevance",
 * etc). Values, probabilities, and confidence are carried for shadow-mode
 * agreement analysis and the eval variance layer — the API key is never
 * attached to either event.
 */

export type JudgmentEvaluated = {
  readonly _tag: "JudgmentEvaluated";
  /** Which consumer/integration made this call, e.g. "strategy-selection", "eval:relevance". */
  readonly site: string;
  /** Which backend answered — "jev", "llm", or a future third provider's name. */
  readonly backend: string;
  /** Question ids answered, each with its kind/value/probabilities/confidence, serialized for the event bus. */
  readonly answers: ReadonlyArray<{
    readonly id: string;
    readonly kind: "noul" | "choice" | "score";
    readonly value: string | number | boolean;
    readonly confidence?: number;
    readonly calibrated?: boolean;
  }>;
  readonly latencyMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
};

export type JudgmentFailed = {
  readonly _tag: "JudgmentFailed";
  readonly site: string;
  readonly backend: string;
  /** The `JudgmentError` tag, e.g. "JudgmentTimeout", "JudgmentUnauthorized". */
  readonly errorTag: string;
  readonly message: string;
  readonly latencyMs: number;
};

/**
 * Fired by a runtime site running a `JudgmentBackend` in SHADOW mode (Phase C:
 * strategy-selection, complexity-router, task-comprehension, etc) — the
 * judgment answer is computed but never consumes the decision actually made.
 * Distinct from `JudgmentEvaluated` (which reports on every
 * `JudgmentService.ask()` call at whatever site name the layer was
 * constructed with) because shadow analysis needs the current heuristic/LLM
 * decision and an agreement verdict alongside the judgment's answer,
 * correlated per real production call — not reconstructable from
 * `JudgmentEvaluated` alone. Backend-agnostic by design: `judged` holds
 * whichever `JudgmentBackend` the site's `JudgmentService` was constructed
 * with (jev, llm, or a future third provider) — never hardcode a vendor name
 * onto this field or its consumers.
 */
export type JudgmentShadow = {
  readonly _tag: "JudgmentShadow";
  /** Which shadow site fired, e.g. "strategy-selection", "complexity-router". */
  readonly site: string;
  /** The judgment backend's answer, or `null` if the call failed/timed out. */
  readonly judged: string | null;
  /** The decision actually used (from the existing heuristic/LLM path), unaffected by `judged`. */
  readonly current: string;
  /** `judged === current`, or `null` when `judged` is null (no answer to compare). */
  readonly agreement: boolean | null;
  /**
   * The judgment answer's own confidence (0-1), or `null` when `judged` is
   * null. Enables confidence-gated analysis of shadow disagreements (see
   * docs.typesafe.ai/patterns/confidence-routing) — bucket high-confidence
   * disagreement (real routing gap) from low-confidence disagreement (noise)
   * from existing event data instead of re-running a spike each time.
   */
  readonly confidence: number | null;
};

/**
 * Typed audit event emitted on every `answer-for-me` approval judgment
 * (Tier-1 System-1 model verdict or Tier-2 deterministic red-line floor).
 * Carries the tool name, resolved effect, tier, optional model and confidence,
 * decision, rationale, and latency so `rax diagnose` and Cortex have complete
 * glass-box auditability.
 */
export type ApprovalJudged = {
  readonly _tag: "ApprovalJudged";
  /** Id of the run whose tool call was judged; absent when the judge ran outside a run. */
  readonly taskId?: string;
  /** Name of the tool call being evaluated. */
  readonly toolName: string;
  /** Resolved {@link ToolEffect} of the call (`"read" | "write" | "destructive" | "unknown"`). */
  readonly effect: "read" | "write" | "destructive" | "unknown";
  /** Which tier produced this verdict: `"system1"` (JudgmentService) or `"redline"` (deterministic floor). */
  readonly tier: "system1" | "redline";
  /** Model or backend identifier when judged by System-1; absent on deterministic red-line hits. */
  readonly model?: string;
  /** Structured verdict from the approval judge. */
  readonly decision: "approve" | "deny" | "escalate-to-human";
  /** Calibrated or estimated confidence in `[0, 1]` when produced by System-1; absent on red-line hits. */
  readonly confidence?: number;
  /** Human-readable explanation of why this verdict was reached. */
  readonly rationale: string;
  /** Wall-clock latency of the judgment evaluation in milliseconds. */
  readonly latencyMs: number;
};
