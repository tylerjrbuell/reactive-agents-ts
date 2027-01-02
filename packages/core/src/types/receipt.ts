import type { TrustGrantReceiptSummary } from "./trust-grant.js";
import type { CheckEvaluationResult, CheckVerdict } from "./check.js";
import type { ToolCallFailureKind } from "./events/core-events.js";

/**
 * TrustReceipt v1 — graded evidence about HOW an answer was produced.
 * NOT a truth certificate: `verdict` grades the run's evidence trail, not
 * the factual correctness of the output (spec 08 §4.3 honest-claims note).
 *
 * Computed from IN-MEMORY run data at result assembly (tool-call outcomes,
 * termination reason, abstention, verifier verdict) — NOT from the trace,
 * so it is present even when tracing is disabled. `computeTrustReceipt` is a
 * pure function: the caller passes `now` (no `Date.now()` inside), so unit
 * tests are deterministic.
 *
 * Mirrored by `TrustReceiptWire` in `@reactive-agents/ui-core`
 * (`packages/ui-core/src/protocol/events.ts`) for the wire/endpoint path —
 * adding a REQUIRED field here requires updating that mirror too.
 */
/**
 * One durable tool-effect entry on the receipt (GH #262). Identity uses the
 * canonical args JSON (stable across provider call-id re-minting), not the
 * toolCallId alone.
 */
export interface EffectReceiptRecord {
  readonly toolName: string;
  /** Canonical (key-sorted) JSON of the tool arguments. */
  readonly argsJson: string;
  readonly status: "recovered" | "ambiguous-then-replayed";
  /** Framework-minted effect id from the crashed run's pre-effect record. */
  readonly effectId: string;
  readonly iteration: number;
}

/**
 * One declared deliverable's completion status, named on the receipt (B2 /
 * meta-loop 4a). Computed from the RunContract's deliverable specs × the
 * step-based artifact scan: `produced: false` names a MISSING deliverable so a
 * partial multi-file run reports exactly which outputs never landed (rw-8
 * partial-truth: 1 of 3 files → 2 entries with `produced: false`).
 */
export interface DeliverableReceipt {
  /** Human-readable deliverable spec (e.g. "produce the file ./report.md"). */
  readonly spec: string;
  /** True iff the ledger/steps scan verified this deliverable was produced. */
  readonly produced: boolean;
}

/**
 * One harness intervention on the run (north-star spec 2026-07-11 §5b). The
 * receipt's DEBUGGING spine: "what did the harness DO to my run, and under which
 * authority class?" Emitted at every control action — gate redirects, recovery
 * nudges, guard fires, strategy switches, the piece-1 lexical-proposal
 * rejections — so an intervention is visible on the result instead of requiring
 * raw jsonl archaeology (the `c4e964e8` postmortem cost).
 */
export interface InterventionReceipt {
  /** Actor that produced the intervention (evaluator / gate / guard name). */
  readonly actor: string;
  /** Authority class of the actor (spec §3): deterministic > model-grade > lexical. */
  readonly authorityClass: "deterministic" | "model-grade" | "lexical";
  /** Short evidence string naming the concrete signal that drove it. */
  readonly evidence: string;
  /** What the intervention changed about the run. */
  readonly whatChanged: string;
  /** Run iteration at which it fired. */
  readonly iter: number;
}

/**
 * Concrete distress signal that triggered a model escalation: `entropy` (the
 * entropy sensor read the run as diverging), `stall` (no progress across
 * iterations), `empty-args` (the model repeatedly emitted tool calls with empty
 * arguments). One definition shared by the kernel (writer) and runtime (mapper).
 * Not related to the arbitrator's `escalate` action.
 */
export type ModelEscalationReason = "entropy" | "stall" | "empty-args";

/**
 * A run moved from one model to a stronger one mid-run ("model escalation").
 * Modality-neutral: names models and an iteration, never a turn's content.
 */
export interface ModelEscalationFact {
  /** Model the run was using when the distress signal fired. */
  readonly fromModel: string;
  /** Stronger model the run continued on. */
  readonly toModel: string;
  /** Distress signal that triggered the escalation. */
  readonly reason: ModelEscalationReason;
  /** Run iteration (one model call) at which the escalation happened. */
  readonly iteration: number;
}

/**
 * One structured check entry on a {@link TrustReceipt} (e.g., deterministic
 * verification assertions or policy-refusal checks rendered in receipt UIs).
 */
export interface ReceiptCheckEntry {
  /** Stable identifier for this check entry. */
  readonly id: string;
  /** Human-readable label describing what was checked. */
  readonly label: string;
  /** Outcome of this check: passed, failed, or refused by policy. */
  readonly status: "pass" | "fail" | "refused";
  /** Concrete evidence string backing the status. */
  readonly evidence: string;
  /** Optional evidence strength when the check tracks it. */
  readonly strength?: "strong" | "weak" | "none";
}

/**
 * A concrete evidence problem behind a `"partially-grounded"` verdict:
 *
 * - `"unresolved-tool-failure"`: a tool call failed, no later call to the same
 *   tool and target succeeded, and the run did not report the goal as achieved.
 * - `"no-tool-content"`: at least one call succeeded, but none returned domain
 *   content (every result was empty or came from a harness plumbing tool).
 * - `"goal-not-achieved"`: the run reported that it did not achieve the goal.
 */
export type ReceiptEvidenceGap =
  | "unresolved-tool-failure"
  | "no-tool-content"
  | "goal-not-achieved";

export interface TrustReceipt {
  /**
   * Model escalation that happened on this run, if any. Absent on every run
   * that stayed on one model, so existing receipts are byte-identical.
   */
  readonly modelEscalation?: ModelEscalationFact;
  /**
   * TrustGrant activity observed during this run (counts and per-grant match
   * tallies). Absent when no trust grant was created, matched, expired, or
   * revoked during the run, so existing receipts stay byte-identical.
   */
  readonly trustGrants?: TrustGrantReceiptSummary;
  /**
   * Evidence grade for the final answer. `"tool-grounded"` needs at least one
   * successful tool call that returned content: a run whose successful calls
   * all came back empty is `"partially-grounded"`. Full rules, in order:
   * {@link computeTrustReceipt}.
   */
  readonly verdict: "tool-grounded" | "partially-grounded" | "ungrounded" | "abstained" | "failed";
  /** How the verdict was computed. v1 ships heuristic only. */
  readonly method: "heuristic";
  /** 0..1 — confidence in the verdict itself (not in the answer). */
  readonly confidence: number;
  /** Distinct tool names with ≥1 successful substantive call — "substantive" excludes kernel META/termination/memory-retrieval tools (final-answer, task-complete, recall, checkpoint, abstain, etc.; see `isSubstantiveReceiptTool` in runtime/builder/helpers.ts). */
  readonly toolsUsed: readonly string[];
  /**
   * Successful and failed tool calls. `ok` means the call ran without an error,
   * including a call that returned nothing, so `ok > 0` alone does not mean the
   * answer has evidence; read `verdict` for that.
   */
  readonly toolCallStats: { readonly ok: number; readonly failed: number };
  /**
   * Which evidence problems apply to a `"partially-grounded"` run. It lets a
   * consumer tell such a run apart from a clean one that only lacks a
   * deterministic Check. Never empty, and absent on every other verdict.
   *
   * Absent does NOT mean the run is clean, only that none of the
   * {@link ReceiptEvidenceGap} conditions was recorded. A missing deliverable,
   * a verifier rejection, a failed Check, or failed calls on a run that
   * reported its goal achieved do not appear here: also read `deliverables`,
   * `verifierVerdict`, `checkVerdict` and `toolCallStats`.
   */
  readonly evidenceGaps?: readonly ReceiptEvidenceGap[];
  /**
   * Declared deliverables and whether each was produced (B2 / meta-loop 4a).
   * Present only when the RunContract declared at least one concrete
   * deliverable — absent for pure Q&A runs, so receipts for tasks with no
   * deliverable spec stay byte-identical to v1. A partial run (some
   * `produced: false`) names the missing outputs here.
   */
  readonly deliverables?: readonly DeliverableReceipt[];
  /**
   * Harness interventions on this run (spec §5b) — gate redirects, nudges,
   * guard fires, strategy switches, piece-1 proposal rejections. Present only
   * when the run had at least one intervention, so receipts for clean runs stay
   * byte-identical to v1. Ordered by iteration (emission order).
   */
  readonly interventions?: readonly InterventionReceipt[];
  /**
   * Durable tool-effect recovery ledger (GH #262): effects of a crashed run
   * recorded by the RunStore, threaded after resume reconciliation.
   * "recovered" = recorded succeeded and the stored result was injected on
   * resume without re-execution; "ambiguous-then-replayed" = only the
   * pre-effect write committed, the effect may or may not have happened, and
   * the resumed run replayed it. Present only on a durable run that crashed
   * mid-window, so ordinary receipts stay byte-identical.
   */
  readonly effects?: readonly EffectReceiptRecord[];
  /** Terminal reason (mirrors AgentResult.terminatedBy). */
  readonly terminatedBy?: string;
  /**
   * Verifier verdict when the terminal verifier ran.
   *
   * ABSENT means the verifier did NOT run — which is not the same as passing.
   * A run with no evidence to examine (see {@link TrustReceipt.replayed}) leaves
   * this unset rather than reporting `"pass"`, because every check the verifier
   * performs detects a PROBLEM in the evidence: with no evidence there is
   * nothing to detect and it would pass vacuously. Consumers gating on trust
   * must treat absent as "unverified", never as "clean".
   */
  readonly verifierVerdict?: string;
  /** Deterministic 3-state Check verdict when evaluated; absent when no Check ran. */
  readonly checkVerdict?: CheckVerdict;
  /** Full deterministic Check evaluation result when evaluated; absent when no Check ran. */
  readonly checkResult?: CheckEvaluationResult;
  /**
   * The answer was REPLAYED, not produced by this run — a semantic-cache hit.
   * Absent on every ordinary run, so existing receipts are byte-identical.
   *
   * A cache hit short-circuits the agent loop: no LLM call, no tool dispatch,
   * no steps, no ledger. Its `verdict` is therefore `"ungrounded"` and honest as
   * far as it goes, but without this marker a caller cannot distinguish "the
   * model answered from its own knowledge" from "no model ran at all" — and
   * before this existed the replay also carried `verifierVerdict: "pass"`, so a
   * consumer gating on that accepted the evidence-free answer while REJECTING
   * the grounded run that had actually done the work and been escalated.
   */
  readonly replayed?: true;
  /**
   * True when the terminal verifier confirmed the answer honestly reports an
   * unresolved failed or empty tool result without inventing ungrounded values
   * (GH #648). Absent on ordinary runs so receipts stay byte-identical.
   */
  readonly reportsToolGap?: true;
  /**
   * True when one or more tool calls in this run were refused by policy,
   * permission, or posture (e.g., read-only posture blocking a write tool).
   * Absent on non-refused runs so ordinary receipts stay byte-identical.
   */
  readonly policyRefused?: true;
  /**
   * Human-readable reason explaining why policy refused the action, when
   * available. Absent on non-refused runs or when no reason was recorded.
   */
  readonly policyRefusalReason?: string;
  /**
   * Typed failure kind surfaced on the receipt (e.g., `"refused"` when
   * `policyRefused` is true). Absent on ordinary runs so receipts stay
   * byte-identical.
   */
  readonly failureKind?: ToolCallFailureKind;
  /**
   * Structured per-check entries backing the receipt (verification checks or
   * policy-refusal records). Absent when empty or not supplied so ordinary
   * receipts stay byte-identical.
   */
  readonly checks?: readonly ReceiptCheckEntry[];
  /** Fork lineage when this run was forked (Task 6). */
  readonly forkedFrom?: string;
  /** Model + config identity for provenance. */
  readonly modelId: string;
  readonly configHash?: string;
  readonly computedAt: number;
  /**
   * Optional Ed25519 provenance signature (Arc 1 Task 9). Absent by default
   * (zero overhead) — set only when a signing key is configured via
   * `.withReceiptSigning()` or the `RA_RECEIPT_KEY` env var.
   *
   * HONEST-CLAIMS SCOPE: this signature certifies "this receipt, this run,
   * untampered" — that the receipt bytes were produced by the holder of the
   * embedded public key and have not been altered since. It NEVER certifies
   * the correctness of the agent's answer, nor does it change what
   * `verdict` means (still an evidence-trail grade, not a truth claim).
   */
  readonly signature?: {
    readonly alg: "ed25519";
    /** Embedded public key as a JSON-stringified JWK, so verification is self-contained. */
    readonly publicKey: string;
    /** Base64url signature over the stable-stringified receipt (this field excluded). */
    readonly sig: string;
  };
}

/**
 * Compute a {@link TrustReceipt} from in-memory run data.
 *
 * Deterministic verdict rules, evaluated in order (first match wins):
 *   1. `abstained` → `"abstained"` (confidence 0.95) — wins over everything,
 *      including any tool calls made before the agent declined.
 *   2. `!success` → `"failed"` (confidence 0.95).
 *   3. any DECLARED deliverable with `produced: false` → `"partially-grounded"`
 *      (confidence 0.6) — a missing promised artifact is an objective hole in
 *      the evidence trail; an explicit `goalAchieved: true` does not outrank it.
 *   3b. `verifierVerdict` of `reject`/`escalate` → `"partially-grounded"` — the
 *      terminal verifier judged the shipped answer invalid (scaffold leak,
 *      harness parrot, mid-thought continuation, fabricated measurement).
 *   4. a tool call failed against a target it never afterwards succeeded on,
 *      AND the run never claimed a final answer (`goalAchieved !== true`)
 *      → `"partially-grounded"` (confidence 0.6).
 *   5. ≥1 ok tool call that returned content (not marked `empty`) AND
 *      `goalAchieved !== false` → `"tool-grounded"` (confidence 0.8; 0.9 when
 *      `verifierVerdict === "pass"`).
 *   6. ≥1 tool call, but rule 5 did not match → `"partially-grounded"`
 *      (confidence 0.6): no call succeeded, every successful call returned
 *      nothing, or `goalAchieved === false`.
 *   7. zero tool calls → `"ungrounded"` (confidence 0.8) — the model answered
 *      from itself; fine for pure-knowledge tasks, and now VISIBLE.
 *
 * An `empty` call is not a failure. It stays in `toolCallStats.ok` and
 * `toolsUsed`, never triggers rule 4, and resolves an earlier failure on the
 * same target. It only cannot satisfy rule 5 by itself.
 *
 * Rule 4 exists because rule 5 asked only "did ANY tool succeed", which is a
 * non sequitur: a successful read of `orders.json` says nothing about the
 * exchange rate the answer also needed. Measured 2026-07-09 — agents whose
 * `file-read` of `rates.json` returned ENOENT invented a rate (claude-haiku-4-5
 * took 0.873956 off a web search; qwen3:14b assumed 1:1), wrote the wrong
 * number to disk, and this function certified BOTH runs `tool-grounded` at
 * confidence 0.8, because a `file-read` of a DIFFERENT file had succeeded.
 * `failed` was computed one line above the verdict and read only into a display
 * field — computed-never-read, inside the artifact whose whole job is honesty.
 *
 * Why BOTH conjuncts, and not the failed call alone. A failed call cannot by
 * itself separate fabrication from recovery: once `list-directory` shipped,
 * haiku hit the same ENOENT, listed the directory, found the rate in
 * `config.json`, and answered correctly — an identical failed-call signature.
 * What differed was the ending. Both fabricating runs stopped at `end_turn`
 * (`goalAchieved: null`, documented as "treat as maybe"); the recovering run
 * invoked `final-answer` (`true`). Certifying a "maybe" that still carries an
 * open tool failure was the defect. A first draft keyed on `requiredTools`
 * instead, and would have downgraded that correct recovery — a live run caught
 * it before it shipped.
 *
 * Conservative by construction, and NOT ablated: the rule can only move a
 * verdict DOWN. A run that resolves its failures, or that explicitly finishes,
 * is unaffected.
 *
 * `toolsUsed` dedupes tool names, preserving first-seen order, and only
 * counts names from calls that succeeded (`ok: true`).
 */
/**
 * Tool calls that failed and were never re-attempted successfully against the
 * same target — an open hole in the run's evidence trail.
 *
 * A call with no `target` can never be resolved by a later success, since
 * nothing establishes the two calls were about the same thing. That is the
 * conservative direction: an unfingerprinted failure stays counted.
 */
function countUnresolvedFailures(
  toolCalls: readonly { readonly name: string; readonly ok: boolean; readonly target?: string }[],
): number {
  const succeededTargets = new Set<string>();
  for (const tc of toolCalls) {
    if (tc.ok && tc.target !== undefined) succeededTargets.add(`${tc.name} ${tc.target}`);
  }

  let unresolved = 0;
  for (const tc of toolCalls) {
    if (tc.ok) continue;
    if (tc.target !== undefined && succeededTargets.has(`${tc.name} ${tc.target}`)) continue;
    unresolved += 1;
  }
  return unresolved;
}

/**
 * Harness/meta plumbing tools whose output is control-plane metadata rather
 * than domain evidence. Excluded from `returnedContent` grounding checks so
 * plumbing-only output (e.g. `load_mcp_server` returning `{"loaded":true}`)
 * never masks an empty or missing domain tool result.
 */
const RECEIPT_PLUMBING_TOOLS: ReadonlySet<string> = new Set([
  "load_mcp_server",
  "discover-tools",
  "activate-skill",
  "todo",
  "context-status",
  "recall",
]);

export function computeTrustReceipt(input: {
  readonly toolCalls: readonly {
    readonly name: string;
    readonly ok: boolean;
    /**
     * Stable fingerprint of the call's arguments — what the call was ABOUT.
     * Two `file-read`s are the same evidence attempt only when they name the
     * same file. Absent → the call can never be resolved by a later success,
     * which is the conservative direction.
     */
    readonly target?: string;
    /**
     * The call succeeded and returned no content, so it is not evidence for the
     * answer. The caller decides what counts as empty. Absent → the call
     * returned content, or the caller recorded nothing about it. It is still an
     * `ok` call: it counts in `toolCallStats.ok` and `toolsUsed`, and it
     * resolves an earlier failure on the same `target`.
     */
    readonly empty?: true;
    /**
     * Typed reason a failed tool call failed (`"refused"` marks a policy,
     * permission, or posture refusal). Absent on successful calls and on
     * callers that do not track failure kinds.
     */
    readonly failureKind?: ToolCallFailureKind;
  }[];
  readonly terminatedBy?: string;
  readonly verifierVerdict?: string;
  readonly goalAchieved?: boolean | null;
  readonly abstained: boolean;
  readonly success: boolean;
  readonly modelId: string;
  readonly configHash?: string;
  readonly forkedFrom?: string;
  /**
   * Declared deliverables × produced-status, computed by the caller from the
   * RunContract and the run's step-based artifact scan. Passed through verbatim
   * onto the receipt. Omit (or pass empty) for runs with no declared
   * deliverable — the field then stays absent and the receipt is byte-identical
   * to v1.
   */
  readonly deliverables?: readonly DeliverableReceipt[];
  /**
   * Harness interventions on the run (spec §5b), derived by the caller from the
   * reasoning steps via {@link deriveInterventionsFromSteps}. Omit (or pass
   * empty) for runs with no intervention — the field then stays absent and the
   * receipt is byte-identical to v1.
   */
  readonly interventions?: readonly InterventionReceipt[];
  /**
   * True when the answer was REPLAYED from the semantic cache rather than
   * produced by this run. Stamps {@link TrustReceipt.replayed}; omit on every
   * ordinary run so the receipt stays byte-identical.
   */
  readonly replayed?: boolean;
  /**
   * Durable tool-effect recovery ledger (GH #262): effects of a crashed run
   * observed by the RunStore, threaded by the resume path after
   * reconciliation. "recovered" = recorded succeeded, result injected on
   * resume WITHOUT re-execution; "ambiguous-then-replayed" = only the
   * pre-effect write committed, so the effect may or may not have happened
   * and the resumed run replayed it. Caller-derived; omit for zero ordinary
   * runs so the receipt is byte-identical to v1.
   */
  readonly effects?: readonly EffectReceiptRecord[];
  /**
   * Model escalation fact, mapped by the caller from the RunLedger. Passed
   * through verbatim onto {@link TrustReceipt.modelEscalation}; omit when the
   * run never escalated so the receipt stays byte-identical.
   */
  readonly modelEscalation?: ModelEscalationFact;
  /**
   * TrustGrant activity summary for this run. Passed through verbatim onto
   * {@link TrustReceipt.trustGrants}; omit when no grant activity occurred so
   * the receipt stays byte-identical.
   */
  readonly trustGrants?: TrustGrantReceiptSummary;
  /**
   * True when the terminal verifier confirmed the answer honestly reports an
   * unresolved failed or empty tool result (GH #648). Stamps
   * {@link TrustReceipt.reportsToolGap}; omit on ordinary runs so the receipt
   * stays byte-identical.
   */
  readonly reportsToolGap?: boolean;
  /** Optional deterministic 3-state Check verdict; `"verified"` is required for `"tool-grounded"`. */
  readonly checkVerdict?: CheckVerdict;
  /** Optional full deterministic Check evaluation result (its `verdict` supplies `checkVerdict` when omitted). */
  readonly checkResult?: CheckEvaluationResult;
  /**
   * True when the run was refused by policy/posture. Stamps
   * {@link TrustReceipt.policyRefused} and `failureKind: "refused"`; omit on
   * ordinary runs so the receipt stays byte-identical.
   */
  readonly policyRefused?: boolean;
  /**
   * Human-readable policy refusal reason, stamped onto
   * {@link TrustReceipt.policyRefusalReason} when the run was policy-refused.
   */
  readonly policyRefusalReason?: string;
  /**
   * Optional typed failure kind to surface on {@link TrustReceipt.failureKind}.
   * Defaults to `"refused"` when `policyRefused` is true or any tool call has
   * `failureKind === "refused"`.
   */
  readonly failureKind?: ToolCallFailureKind;
  /**
   * Structured check entries to pass through onto {@link TrustReceipt.checks}.
   * Omit (or pass empty) on ordinary runs so the receipt stays byte-identical.
   */
  readonly checks?: readonly ReceiptCheckEntry[];
  readonly now: number;
}): TrustReceipt {
  const ok = input.toolCalls.filter((tc) => tc.ok).length;
  const failed = input.toolCalls.length - ok;

  const toolsUsed: string[] = [];
  const seen = new Set<string>();
  for (const tc of input.toolCalls) {
    if (tc.ok && !seen.has(tc.name)) {
      seen.add(tc.name);
      toolsUsed.push(tc.name);
    }
  }

  const unresolvedFailures = countUnresolvedFailures(input.toolCalls);
  const returnedContent = input.toolCalls.some(
    (tc) => tc.ok && tc.empty !== true && !RECEIPT_PLUMBING_TOOLS.has(tc.name),
  );

  const effectiveCheckVerdict = input.checkVerdict ?? input.checkResult?.verdict;
  const anyPolicyRefused =
    input.policyRefused === true ||
    input.toolCalls.some((tc) => tc.failureKind === "refused");
  const effectiveFailureKind: ToolCallFailureKind | undefined =
    input.failureKind ?? (anyPolicyRefused ? "refused" : undefined);

  const verdict = ((): TrustReceipt["verdict"] => {
    if (input.abstained) return "abstained";
    if (!input.success) return "failed";
    // A declared deliverable the ledger scan could not verify is an objective
    // hole in the evidence trail; goalAchieved: true does not outrank it.
    if (input.deliverables?.some((d) => !d.produced)) return "partially-grounded";
    // The terminal verifier rejected the shipped answer: cap only, never raise.
    if (input.verifierVerdict === "reject" || input.verifierVerdict === "escalate") {
      return "partially-grounded";
    }
    // An open tool failure AND no claim of completion is the fabrication signature.
    if (unresolvedFailures > 0 && input.goalAchieved !== true) return "partially-grounded";
    // "tool-grounded" needs a deterministic `verified` Check AND a call that
    // returned content. A tool call plus a verifier `pass` alone no longer
    // certifies it (the old 0.9 fabrication inflation).
    if (effectiveCheckVerdict === "verified" && returnedContent && input.goalAchieved !== false) {
      return "tool-grounded";
    }
    if (input.toolCalls.length > 0) return "partially-grounded";
    return "ungrounded";
  })();

  const confidence = ((): number => {
    switch (verdict) {
      case "abstained":
        return 0.95;
      case "failed":
        return 0.95;
      case "tool-grounded":
        return 0.9;
      case "partially-grounded":
        return 0.6;
      case "ungrounded":
        return 0.6;
    }
  })();

  // Descriptive only: reads the verdict, never changes it.
  const evidenceGaps: ReceiptEvidenceGap[] = [];
  if (verdict === "partially-grounded") {
    if (unresolvedFailures > 0 && input.goalAchieved !== true) {
      evidenceGaps.push("unresolved-tool-failure");
    }
    if (ok > 0 && !returnedContent) evidenceGaps.push("no-tool-content");
    if (input.goalAchieved === false) evidenceGaps.push("goal-not-achieved");
  }

  return {
    verdict,
    method: "heuristic",
    confidence,
    toolsUsed,
    toolCallStats: { ok, failed },
    ...(evidenceGaps.length > 0 ? { evidenceGaps } : {}),
    ...(input.terminatedBy !== undefined ? { terminatedBy: input.terminatedBy } : {}),
    ...(input.verifierVerdict !== undefined ? { verifierVerdict: input.verifierVerdict } : {}),
    ...(effectiveCheckVerdict !== undefined ? { checkVerdict: effectiveCheckVerdict } : {}),
    ...(input.checkResult !== undefined ? { checkResult: input.checkResult } : {}),
    ...(input.forkedFrom !== undefined ? { forkedFrom: input.forkedFrom } : {}),
    ...(input.deliverables !== undefined && input.deliverables.length > 0
      ? { deliverables: input.deliverables }
      : {}),
    ...(input.interventions !== undefined && input.interventions.length > 0
      ? { interventions: input.interventions }
      : {}),
    ...(input.replayed === true ? { replayed: true as const } : {}),
    ...(input.reportsToolGap === true ? { reportsToolGap: true as const } : {}),
    ...(anyPolicyRefused ? { policyRefused: true as const } : {}),
    ...(anyPolicyRefused &&
    input.policyRefusalReason !== undefined &&
    input.policyRefusalReason.length > 0
      ? { policyRefusalReason: input.policyRefusalReason }
      : {}),
    ...(effectiveFailureKind !== undefined ? { failureKind: effectiveFailureKind } : {}),
    ...(input.checks !== undefined && input.checks.length > 0
      ? { checks: input.checks }
      : {}),
    ...(input.effects !== undefined && input.effects.length > 0
      ? { effects: input.effects }
      : {}),
    ...(input.modelEscalation !== undefined ? { modelEscalation: input.modelEscalation } : {}),
    ...(input.trustGrants !== undefined ? { trustGrants: input.trustGrants } : {}),
    modelId: input.modelId,
    ...(input.configHash !== undefined ? { configHash: input.configHash } : {}),
    computedAt: input.now,
  };
}

// ─── Interventions (spec §5b) ──────────────────────────────────────────────────

/** The minimal step shape {@link deriveInterventionsFromSteps} reads. */
export interface InterventionStepLike {
  readonly metadata?: {
    readonly intervention?: {
      readonly actor: string;
      readonly authorityClass: "deterministic" | "model-grade" | "lexical";
      readonly evidence: string;
      readonly whatChanged: string;
      readonly iter: number;
    };
  };
}

/**
 * Collect the harness interventions recorded on a run's reasoning steps into the
 * receipt shape (spec §5b). Pure — the kernel records each intervention on the
 * step that carried it (`metadata.intervention`); this scans those out in order.
 * Callers (runtime receipt assembly) pass the result to
 * {@link computeTrustReceipt} as `interventions`.
 */
export function deriveInterventionsFromSteps(
  steps: readonly InterventionStepLike[] | undefined,
): readonly InterventionReceipt[] {
  if (!steps || steps.length === 0) return [];
  const out: InterventionReceipt[] = [];
  for (const s of steps) {
    const i = s.metadata?.intervention;
    if (i === undefined) continue;
    out.push({
      actor: i.actor,
      authorityClass: i.authorityClass,
      evidence: i.evidence,
      whatChanged: i.whatChanged,
      iter: i.iter,
    });
  }
  return out;
}

/**
 * Render a receipt's interventions as a human-readable block (spec §5b — the
 * debugging surface). Returns the count header plus one line per entry naming
 * the actor, its authority class, and what it changed. Empty string when the
 * run had no interventions, so callers can concatenate unconditionally.
 */
export function formatInterventions(receipt: TrustReceipt): string {
  const entries = receipt.interventions ?? [];
  if (entries.length === 0) return "";
  const lines = entries.map(
    (i) => `  - [${i.authorityClass}] ${i.actor} @iter ${i.iter}: ${i.whatChanged} (${i.evidence})`,
  );
  return `Harness interventions (${entries.length}):\n${lines.join("\n")}`;
}
