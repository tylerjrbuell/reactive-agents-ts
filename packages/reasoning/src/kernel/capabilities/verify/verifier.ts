// File: src/kernel/capabilities/verify/verifier.ts
//
// Verifier — first-class capability for the Verify concern (North Star v3.0
// §3.1 capability #8). Promoted to a single-owner service in Sprint 3.2.
//
// Why a port:
//   - Pre-Sprint-3.2, "did the action succeed?" was answered in scattered
//     places: the tool's own success boolean, isSatisfied() in quality-utils,
//     evidence-grounding scattered in act.ts, requirement-state checks
//     elsewhere. No single place could answer "what did the verifier decide
//     about this action's outcome?"
//   - The Verifier reifies that single answer. Every effector output passes
//     through verify(); the structured VerificationResult is stored on the
//     observation step's metadata and emitted as a TraceEvent so downstream
//     consumers (Arbitrator in S3.3, Reflection in S3.4, Learning in S3.5)
//     all consult the same signal.
//
// Lifecycle:
//   - Pure function. No side effects. No state mutation.
//   - Runs ONCE per effector output (every tool execution, every meta-tool
//     invocation, every final-answer attempt).
//   - act.ts wires the call; the Verifier doesn't drive the loop.
//
// What this is NOT:
//   - Not a strategy switcher (Decide owns that)
//   - Not a termination authority (Decide owns that — the Arbitrator)
//   - Not a memory writer (Learn owns that)
//   - Just: did the action achieve its purpose? Pass/fail with reasons.

import { Effect } from "effect";
import { META_TOOLS, requestedChange, type RunPosture } from "@reactive-agents/core";
import type { ReasoningStep } from "../../../types/index.js";
import type { ObservationResult } from "../../../types/observation.js";
import { isSatisfied, detectContinuationIntent } from "./quality-utils.js";
import {
  buildEvidenceCorpusFromSteps,
  validateNumericGrounding,
  detectFabricatedMeasurement,
  detectContradictedTestClaim,
  detectFabricatedListedEntities,
  resolveFabricationGuardMode,
  type FabricationGuardMode,
} from "./evidence-grounding.js";
import { detectScaffoldLeak } from "./scaffold-leak.js";
import { detectDegenerateRepetition } from "./degenerate-repetition.js";
import { identifierGroundingText } from "./claimed-identifiers.js";
import { attemptedToolNames, describeUnbackedClaim, succeededToolNames, unbackedClaimedActions } from "./claimed-actions.js";
import { emitVerifierVerdict } from "../../utils/diagnostics.js";
import { judgmentCompletionShadow } from "./completion-judgment-shadow.js";
import { sanitizeForJudgment } from "./judgment-text-budget.js";
import { looksLikeHarnessInternalText } from "./harness-internal-text.js";
import { isCapabilityInquiry } from "../sense/give-up-answer.js";
import { resolveCurrentTurn } from "../../contract/current-turn.js";
import { isSafetyPolicyRefusal } from "./safety-refusal.js";
import { allToolCallsFailedCheck, detectHonestToolGapReport, hasVerifiedStallEvidence } from "./honest-gap-report.js";
import { placeholderOrFailureAbstentionCheck, uninspectedSpillCheck } from "./spill-grounding.js";
import type { RunContract } from "../../contract/run-contract.js";
import { unfulfilledActionContractReason } from "../../loop/action-required-check.js";

const FILE_MUTATING_TOOL_RE = /(?:^|\/)(?:file-(?:edit|write)|(?:edit|write|patch)-file|apply-patch)$/;
const ANY_MUTATING_TOOL_RE = /(?:^|\/)(?:file-(?:edit|write)|(?:edit|write|patch)-file|apply-patch|shell-execute|code-execute|terminal|bash)$/;
const REQUESTED_FILE_PATH_RE =
  /(?:[\w.-]+\/[\w./-]+)|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|c|h|cpp|hpp|cs|swift|kt|md|json|ya?ml|toml|txt|csv|html|css|sh|sql)\b/i;

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Inputs the Verifier consults when evaluating an action's outcome.
 *
 * Kept as flat, structured data so the Verifier remains a pure function:
 * given the same context, it returns the same VerificationResult.
 */
export interface VerificationContext {
  /** Tool name or action verb that just executed. */
  readonly action: string;
  /** Result content from the action (tool output, LLM answer, etc.). */
  readonly content: string;
  /** Action's own success signal — usually from the tool handler. */
  readonly actionSuccess: boolean;
  /** Original task description — used for grounding + completion checks. */
  readonly task: string;
  /** Steps prior to this verification — used for evidence corpus. */
  readonly priorSteps: readonly ReasoningStep[];
  /** Required tools the harness expects to be called before completion. */
  readonly requiredTools?: readonly string[];
  /**
   * Relevant tools — classifier-inferred set the agent likely needs for the
   * task. Distinct from requiredTools (which is enforced by the dispatcher).
   * The Verifier consults this to detect "agent took no action despite
   * classifier suggesting tools were needed" — a common failure mode where
   * the model parrots system guidance without invoking any tool.
   */
  readonly relevantTools?: readonly string[];
  /** Tools called so far this run. */
  readonly toolsUsed?: ReadonlySet<string>;
  /**
   * Tool names the user actually registered for the agent (excluding meta-tools).
   * Distinct from requiredTools/relevantTools (classifier output). The Verifier
   * uses this for a classifier-independent "agent took action" check: if the
   * user gave the agent data tools but the agent shipped output without
   * invoking any of them, the answer is suspect — common parrot failure mode.
   */
  readonly availableUserTools?: readonly string[];
  /** Every tool name the run can resolve, including MCP tools hydrated mid-run (claimed-tool-results.ts). */
  readonly catalogToolNames?: readonly string[];
  /** Text the run's sources hold, for the ungrounded-identifier check (claimed-identifiers.ts). Absent: steps, scratchpad and task. */
  readonly identifierGrounding?: string;
  /**
   * When true, the action represents a terminal output (final answer,
   * task-complete, etc.) and the Verifier should run completion + grounding
   * checks. Otherwise, only the action-level checks run.
   */
  readonly terminal?: boolean;
  /**
   * The kernel's `state.meta.terminatedBy` value when verifying terminal
   * output. Distinguishes model-authored answers from harness-assembled
   * fallbacks. The Verifier rejects `"harness_deliverable"` outputs because
   * they indicate the model failed to synthesize — the harness dumped
   * scratchpad artifacts to give the user *something*. That's a signal of
   * synthesis failure, not a synthesized answer, regardless of grounding.
   *
   * Empirical motivation (2026-05-06, cogito:14b T5 trace
   * `01KQZFHFQA97RHHCNXQ792VWNQ`): harness assembled raw `[{...}]` JSON
   * from `_tool_result_*` keys; synthesis-grounded passed because every
   * "claim" was verbatim from observations; quality scorer rated
   * faithfulness=7%. Without this signal the verifier had no way to tell
   * fallback from synthesis.
   */
  readonly terminatedBy?: string;
  /** Which terminal site ended the run (e.g. `"stall-deliverable"`). */
  readonly terminalSite?: string;
  /** True when every declared `artifact-produced` requirement is satisfied in the ledger. */
  readonly deliverableEvidenceVerified?: boolean;
  /** Opt-in grounding config. Absent ⇒ numeric grounding does NOT run. */
  readonly grounding?: import("../../state/grounding-config.js").GroundingConfig;
  /**
   * Fabricated-measurement guard mode. ALWAYS-ON by default (absent ⇒ `block`):
   * the high-precision fabrication check polices invented empirical
   * measurements (benchmark timings, % speed-ups) that no tool produced. Set
   * `"warn"` for advisory-only or `"off"` to disable. Configurable end-to-end
   * via `.withFabricationGuard()`.
   */
  readonly fabricationGuard?: FabricationGuardMode;
  /**
   * True when the run switched the unverified-execution-claim rule off
   * (`disabledGuards: ["unverified_execution_claim"]`, measurement only): the
   * claimed-action check then ignores claimed execution outcomes ("all tests
   * pass") and still checks claimed completed actions.
   */
  readonly unverifiedExecutionClaimOff?: boolean;
  /** Scratchpad for resolving storedKey→full tool data in the grounding corpus. */
  readonly scratchpad?: ReadonlyMap<string, string>;
  /** Run posture (e.g. "plan"), used to avoid requiring edits in plan posture. */
  readonly posture?: RunPosture;
  /** Delivery scope ("step" = plan-execute sub-kernel; parent owns file writes). */
  readonly deliveryScope?: "step";
  /** Compiled RunContract for action-required terminal verification. */
  readonly runContract?: RunContract;
  /** Refs/storedKeys whose full content was shipped inline (conversation-assembly / curator). */
  readonly inlineRefs?: ReadonlySet<string>;
  /** Whether `recall` is available on this run's tool surface. */
  readonly recallAvailable?: boolean;
}

/**
 * Severity of a Verifier check's outcome. GH #121 / I5 promotion of the
 * pre-existing binary `passed: boolean` into a four-level scale so that
 * downstream consumers (Loop Controller, Arbitrator, strategy switcher)
 * can distinguish "passed cleanly" from "advisory warning" from
 * "rejected but recoverable" from "rejected and must escalate".
 *
 * Semantics (consumer contract):
 *   - `pass`     : check succeeded; no action needed.
 *   - `warn`     : advisory failure; surface with warning but don't suppress.
 *                  Maps to the legacy soft-fail concept (evidence/synthesis
 *                  grounding that may miss compressed observations).
 *   - `reject`   : the output is wrong as-shipped; suppress and fail the
 *                  run OR retry within the current strategy.
 *   - `escalate` : the output is structurally compromised (harness fallback,
 *                  shallow give-up); the loop should switch strategy or
 *                  escalate to human-in-loop rather than retry in place.
 *
 * Defaulting rule (back-compat): when a custom Verifier returns checks
 * without `severity`, the default is `passed ? 'pass' : 'reject'`. This
 * preserves the prior binary semantics for any external Verifier impl.
 */
export type VerificationSeverity = "pass" | "warn" | "reject" | "escalate";

/**
 * One named check the Verifier ran with its outcome and reason.
 *
 * Checks are listed in order — gate scenarios + reflection consumers can
 * scan the list to find the first failed check (the "lead" reason for
 * verification failure).
 *
 * `severity` (GH #121 / I5) is the structured signal Loop Controller
 * consumes. `passed` is retained for back-compat — when a check sets
 * `severity`, `passed` MUST also be set consistently (`passed = severity ===
 * 'pass' || severity === 'warn'`). Producers should set both; consumers
 * that read `severity` should call {@link checkSeverity} for the safe
 * default that handles legacy producers.
 */
export interface VerificationCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly reason?: string;
  /**
   * Severity classification. Optional for back-compat with external
   * Verifier implementations that predate GH #121. When absent, treat as
   * `passed ? 'pass' : 'reject'` (see {@link checkSeverity}).
   */
  readonly severity?: VerificationSeverity;
}

/**
 * Resolve a check's severity with the back-compat default. External
 * Verifier implementations that haven't migrated to per-check severity
 * still produce sensible outcomes through this helper.
 */
export function checkSeverity(check: VerificationCheck): VerificationSeverity {
  if (check.severity !== undefined) return check.severity;
  return check.passed ? "pass" : "reject";
}

/**
 * The Verifier's structured verdict on a single action's outcome.
 *
 * Field semantics post-GH #121:
 *   - `verified` is a **derived** convenience boolean. True iff every
 *     check's severity is `pass`. Any non-pass severity (warn, reject,
 *     escalate) flips it to false — this preserves the legacy contract
 *     used by runner.ts and existing tests, while the finer-grained
 *     severity field below tells the Loop Controller HOW to react.
 *   - `softFail` is a **derived** convenience boolean for the legacy
 *     advisory-failure path. True iff at least one check is `warn` AND
 *     no check is `reject`/`escalate`. Kept on the result so existing
 *     consumers (runner.ts §8.6, telemetry) continue to work unchanged.
 *   - `severity` is the overall severity for downstream branching:
 *     escalate > reject > warn > pass.
 *   - `checks` carries the per-check `severity` (GH #121 / I5) — this is
 *     the structured signal Loop Controller and Arbitrator consume.
 *
 * Loop Controller mapping (runner.ts):
 *   - severity = pass     → terminal acceptance
 *   - severity = warn     → surface output with verifierWarning metadata
 *   - severity = reject   → suppress output + fail (retry within strategy)
 *   - severity = escalate → suppress + tag for strategy switch / HIL
 */
export interface VerificationResult {
  readonly verified: boolean;
  readonly checks: readonly VerificationCheck[];
  readonly summary: string;
  /**
   * The action this result describes. Forwarded for telemetry / trace
   * consumers that need to correlate verifications with actions.
   */
  readonly action: string;
  /**
   * When true, the failure is advisory only — the caller should surface
   * the output with a warning rather than suppressing it. Derived from
   * per-check severity post-GH #121.
   */
  readonly softFail: boolean;
  /**
   * Highest-severity failure across all checks, or `'pass'` when all
   * checks passed. The Loop Controller reads this to choose between
   * accept / warn-and-surface / suppress-and-retry / escalate.
   * GH #121 / I5.
   *
   * Optional for back-compat with existing external Verifier
   * implementations (runtime lean mode, custom verifiers in tests) that
   * predate I5. Consumers should default to deriving from
   * `verified`/`softFail` when this field is absent — see
   * {@link resolveResultSeverity}.
   */
  readonly severity?: VerificationSeverity;
  /** True when the terminal answer honestly reports a failed/empty tool result (GH #648). */
  readonly reportsToolGap?: true;
}

/**
 * Resolve a VerificationResult's overall severity with the back-compat
 * default. Use this when consuming `result.severity` from external
 * Verifier implementations that may not yet emit the field.
 *
 * Default rule mirrors the legacy boolean shape:
 *   - verified=true            → pass
 *   - softFail=true            → warn
 *   - else                     → reject (no way to distinguish escalate
 *                                without the explicit field)
 */
export function resolveResultSeverity(result: VerificationResult): VerificationSeverity {
  if (result.severity !== undefined) return result.severity;
  if (result.verified) return "pass";
  if (result.softFail) return "warn";
  return "reject";
}

/**
 * The Verifier port. Production injects {@link defaultVerifier}; tests
 * can swap in fakes to assert wiring (e.g., that act.ts always calls
 * verify() after every effector output).
 */
export interface Verifier {
  verify(ctx: VerificationContext): VerificationResult;
}

// ─── Default implementation ───────────────────────────────────────────────────

/**
 * Helper — returns the first failing check's reason, or "all checks passed".
 */
function buildSummary(action: string, checks: readonly VerificationCheck[]): string {
  const firstFailed = checks.find((c) => !c.passed);
  if (firstFailed) {
    return `${action}: failed at ${firstFailed.name}${firstFailed.reason ? ` (${firstFailed.reason})` : ""}`;
  }
  return `${action}: ${checks.length} check${checks.length === 1 ? "" : "s"} passed`;
}

/**
 * Plain-English translation of a check's internal `name`, for user-facing
 * surfaces (the TTY status line, `agent.run()` warnings). `buildSummary()`
 * above stays internal-jargon-verbatim on purpose — it's the diagnostic
 * string traces/receipts key off — but that same string used to be piped
 * straight into the runner's user-visible warning log, so a first-time user
 * saw raw check-ids like `output-is-model-authored` instead of a sentence.
 * Falls back to `undefined` for any check name not listed here (new checks
 * degrade to the raw summary rather than silently going missing).
 */
const CHECK_NAME_EXPLANATIONS: Readonly<Record<string, string>> = {
  "action-success": "the tool call behind this answer failed",
  "non-empty-content": "the answer came back empty",
  "output-is-model-authored":
    "the model didn't produce a final answer itself — the framework assembled one from raw tool results instead",
  "agent-took-action": "the agent answered without using a tool it was required to use",
  "mutating-task-took-action": "the task asked to modify a file, but no file-editing or mutating tool was attempted",
  "output-not-harness-parrot": "the output echoed an internal framework message instead of answering",
  "output-not-shallow-giveup": "the agent gave up without trying tools that were still available",
  "output-not-continuation-intent": "the output looked like a mid-thought, not a finished answer",
  "scaffold-leak": "internal framework text leaked into the output",
  "output-not-degenerate-repetition": "the output repeated the same text over and over instead of answering",
  "output-not-fabricated-measurement": "the output stated a measurement no tool actually produced",
  "output-not-contradicted-test-claim": "the output's claim contradicted the actual tool result",
  "output-not-unbacked-action-claim": "the output said an action was done, but the tool that does it never ran",
  "evidence-grounded": "a number in the output didn't match the tool evidence",
  "output-not-fabricated-listed-entities": "some named items in the answer don't appear in the tool evidence",
  "all-tool-calls-failed": "every tool call attempted during this run failed",
  "spilled-observation-inspected": "a truncated tool result omitting records was never inspected before answering",
  "output-not-placeholder-or-failure": "the output contained a masked placeholder or unresolved retrieval-failure abstention",
};

export function humanizeVerifierFailure(checkName: string): string | undefined {
  return CHECK_NAME_EXPLANATIONS[checkName];
}

/**
 * The user-facing warning line for a failed terminal verdict. A `warn`
 * verdict is advisory — the answer ships unchanged — so its line says
 * "advisory", never "rejected" (2026-11-17 launch smoke test: a correct
 * answer printed "terminal output rejected (severity=warn)"). Reject and
 * escalate verdicts keep the "rejected" wording. The raw check-id summary
 * rides in `context` when a plain-English explanation leads the message.
 */
export function terminalVerdictLogMessage(verdict: VerificationResult): {
  readonly message: string;
  readonly context?: string;
} {
  const severity = resolveResultSeverity(verdict);
  const advisory = severity === "warn";
  const firstFailedCheck = verdict.checks.find((c) => !c.passed);
  const friendlyReason = firstFailedCheck ? humanizeVerifierFailure(firstFailedCheck.name) : undefined;
  if (friendlyReason === undefined) {
    return {
      message: advisory
        ? `[verifier] advisory (severity=${severity}): ${verdict.summary}`
        : `[verifier] terminal output rejected (severity=${severity}): ${verdict.summary}`,
    };
  }
  return {
    message: advisory
      ? `Advisory check on the model's answer (answer kept): ${friendlyReason}.`
      : `The model's answer needed a second look: ${friendlyReason}.`,
    context: `[verifier] severity=${severity}: ${verdict.summary}`,
  };
}

/**
 * Default Verifier — wraps the existing quality / evidence / requirement
 * helpers under a single typed contract. Behavior is intentionally
 * conservative: today's checks are the same as today's scattered checks,
 * just routed through one entry point. Future sprints can add new checks
 * (per-tier thresholds, learned heuristics, model-specific gates) without
 * touching the call sites.
 *
 * Check order matters — earlier checks gate later ones via short-circuit
 * semantics (if action-level fails, terminal-only checks are skipped).
 */
export const defaultVerifier: Verifier = {
  verify(ctx: VerificationContext): VerificationResult {
    const checks: VerificationCheck[] = [];

    // ── Check 1: action-success ──────────────────────────────────────────────
    // The tool handler's own success signal. Almost every other check is
    // moot if the action itself errored.
    // Severity: failure is `reject` — the action errored; output is invalid.
    const actionContractReason =
      ctx.terminal === true && ctx.actionSuccess ? unfulfilledActionContractReason(ctx) : undefined;
    const actionSuccessPassed = ctx.actionSuccess && actionContractReason === undefined;
    checks.push({
      name: "action-success",
      passed: actionSuccessPassed,
      severity: actionSuccessPassed ? "pass" : "reject",
      reason: !ctx.actionSuccess ? `${ctx.action} returned success=false` : actionContractReason,
    });

    // ── Check 2: non-empty-content ───────────────────────────────────────────
    // An action that succeeded but produced zero bytes is suspicious.
    // Severity: failure is `reject` — terminal verification of empty output
    // is never a deliverable; for non-terminal observations the existing
    // legacy semantics treated this as a hard fail too.
    const hasContent = ctx.content.trim().length > 0;
    checks.push({
      name: "non-empty-content",
      passed: hasContent,
      severity: hasContent ? "pass" : "reject",
      reason: hasContent ? undefined : "action returned empty content",
    });

    // ── Terminal-only checks ─────────────────────────────────────────────────
    // Skip these for non-terminal actions. They're expensive and only
    // meaningful when evaluating a candidate final answer.
    if (ctx.terminal && actionSuccessPassed && hasContent) {
      // Check 3a: output-is-model-authored — reject harness_deliverable raw dumps
      // and stall-terminated harness_synthesis when no verified deliverable evidence landed.
      const taskText = typeof ctx.task === "string" ? resolveCurrentTurn(ctx.task).text : "";
      const safetyRefusal = isSafetyPolicyRefusal(ctx.priorSteps, ctx.content);
      const unverifiedStallSynthesis =
        ctx.terminatedBy === "harness_synthesis" &&
        ctx.terminalSite === "stall-deliverable" &&
        !hasVerifiedStallEvidence(ctx.priorSteps, ctx.deliverableEvidenceVerified);
      if ((ctx.terminatedBy === "harness_deliverable" || unverifiedStallSynthesis) && !safetyRefusal) {
        checks.push({
          name: "output-is-model-authored",
          passed: false,
          severity: "escalate",
          reason: unverifiedStallSynthesis
            ? "output was salvaged by stall_deliverable (terminatedBy=harness_synthesis) with zero verified deliverable evidence"
            : "output was assembled by harness fallback (terminatedBy=harness_deliverable) — model never produced a synthesized final answer",
        });
      }
      const allFailed = allToolCallsFailedCheck(ctx.priorSteps, ctx.terminatedBy, safetyRefusal);
      if (allFailed !== undefined) checks.push(allFailed);
      const uninspectedSpill = uninspectedSpillCheck(ctx.priorSteps, ctx.terminatedBy, safetyRefusal, { inlineRefs: ctx.inlineRefs, recallAvailable: ctx.recallAvailable, task: ctx.task, hasStrictContract: (ctx.requiredTools?.length ?? 0) > 0 || (ctx.runContract?.deliverables?.length ?? 0) > 0 });
      if (uninspectedSpill !== undefined) checks.push(uninspectedSpill);
      const placeholderOrFailure = placeholderOrFailureAbstentionCheck(ctx.content, ctx.priorSteps, ctx.terminatedBy, safetyRefusal);
      if (placeholderOrFailure !== undefined) checks.push(placeholderOrFailure);

      // required-tools-satisfied lives in runner.ts §8 (delegation-aware); verifier focuses on output quality.

      // Check 3b: agent-took-action (only when user REQUIRED tools).
      //
      // History: this check originally fired whenever the user had ANY data
      // tools wired (availableUserTools non-empty). That was tuned for the
      // p01b spike (cogito:8b on rw-2) where the agent fabricated answers
      // without calling required tools. Generalized as default, the check
      // false-positives on every task that doesn't need tools — e.g. asking
      // for the capital of France while a `recall` tool is also wired
      // produces a verifier rejection because no data tool was called, even
      // though the agent answered correctly from prior knowledge.
      //
      // Stage 5 quality fix: gate on explicit user intent. If the user
      // declared `requiredTools`, enforce. Otherwise, the agent is free to
      // answer from knowledge. The p01b case is preserved because that
      // scenario has explicit `requiredTools: ["search-orders"]`.
      const requiredDataTools = (ctx.requiredTools ?? []).filter(
        (t) => !META_TOOLS.has(t),
      );
      // Severity: failure is `reject` — agent shipped output without any
      // required data tool call, but a retry within the same strategy can
      // recover (model often complies on the next iteration once nudged).
      if (requiredDataTools.length > 0) {
        const used = ctx.toolsUsed ?? new Set<string>();
        const nonMetaUsed = [...used].filter((t) => !META_TOOLS.has(t));
        const tookAction = nonMetaUsed.length > 0;
        checks.push({
          name: "agent-took-action",
          passed: tookAction,
          severity: tookAction ? "pass" : "reject",
          reason: tookAction
            ? undefined
            : `agent shipped output without calling any required data tool (required: ${requiredDataTools.join(", ")})`,
        });
      }

      // Check 3b': mutating-task-took-action (P1 #7).
      // Reject prose-only replies on tasks explicitly asking to fix/edit/modify
      // a concrete file when file-mutating tools are available and ZERO mutating
      // actions were attempted. Plan posture and safety refusals are exempt.
      if (ctx.posture !== "plan" && ctx.deliveryScope !== "step" && !safetyRefusal) {
        const fileMutatingAvailable = (ctx.availableUserTools ?? []).filter((t) => FILE_MUTATING_TOOL_RE.test(t));
        if (fileMutatingAvailable.length > 0) {
          const changeReq = requestedChange(taskText, fileMutatingAvailable);
          if (changeReq !== undefined && REQUESTED_FILE_PATH_RE.test(changeReq)) {
            const attempted = new Set([...attemptedToolNames(ctx.priorSteps), ...(ctx.toolsUsed ?? [])]);
            const attemptedMutating = [...attempted].some((t) => ANY_MUTATING_TOOL_RE.test(t));
            if (!attemptedMutating) {
              checks.push({
                name: "mutating-task-took-action",
                passed: false,
                severity: "reject",
                reason: `task requested file modification ("${changeReq}") but zero mutating tools were attempted`,
              });
            }
          }
        }
      }

      // Check 3c: output-not-harness-parrot
      // Detect when the agent's "answer" is a near-verbatim echo of a
      // recent harness_signal step (recovery nudge, oracle nudge, loop-
      // detector follow-up, dispatcher status). Per types/step.ts:
      // `isUserVisibleStep` — harness_signal content "MUST" be filtered
      // from deliverables; without enforcement here it leaks to the user
      // when the LLM, presented with a steering signal in its context,
      // echoes it back as a thought that subsequently gets promoted to
      // state.output via §8.7 consolidation.
      //
      // Two matchers, both deliberately conservative:
      //   (a) output starts with the harness's distinctive "⚠️ " prefix
      //       (real LLM answers virtually never do).
      //   (b) stripped output exactly equals or is contained in / contains
      //       the stripped content of a recent harness_signal step (look
      //       back ≤10 steps).
      //
      // Conservative bounds: only fires on terminal verification where
      // the agent has produced a candidate final answer; would-be false
      // positive only when an LLM legitimately reproduces a system
      // notice verbatim — extremely rare in practice.
      const HARNESS_SIGNAL_PREFIX = "⚠️ "; // "⚠️ "
      const stripPrefix = (s: string): string =>
        s.replace(/^[\s⚠️]+/, "").trim();
      const strippedOutput = stripPrefix(ctx.content);
      const startsWithHarnessPrefix = ctx.content.trimStart().startsWith(
        HARNESS_SIGNAL_PREFIX,
      );

      const recentHarnessSignals = ctx.priorSteps
        .slice(-10)
        .filter((s) => s.type === "harness_signal")
        .map((s) => stripPrefix(s.content))
        .filter((c) => c.length > 0);

      let parrotMatch: string | null = null;
      if (strippedOutput.length > 0) {
        for (const sig of recentHarnessSignals) {
          if (
            strippedOutput === sig ||
            strippedOutput.includes(sig) ||
            sig.includes(strippedOutput)
          ) {
            parrotMatch = sig;
            break;
          }
        }
      }

      // HS-cleanup-1: framework markup is stripped at producers (think.ts
      // rationale strip + `step.metadata.frameworkInstrumentation` tags).
      // This verifier check remains as a **producer-regression alarm** —
      // if ANY of these patterns reach the verifier, a producer is leaking
      // scaffold into model-visible content. Fail loud; don't fix silently.
      const PRODUCER_REGRESSION_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
        { pattern: /<rationale\s+call="[^"]*"/i, label: "rationale-XML wrapper (think.ts strip regression)" },
        { pattern: /<\/rationale>/i, label: "orphan rationale-XML close tag (think.ts strip regression)" },
        { pattern: /(^|\n)\[CRITIQUE\s+\d+\]\s+[A-Z]+:/i, label: "reflexion CRITIQUE marker (frameworkInstrumentation tag regression)" },
        { pattern: /(^|\n)\[TOT\]\s/i, label: "tree-of-thought marker (frameworkInstrumentation tag regression)" },
        { pattern: /^\s*\[[^\]]+\s+result\s+[—\-]/i, label: "tool-result preview wrapper (act fallback path regression)" },
      ];
      const producerLeak = PRODUCER_REGRESSION_PATTERNS.find(
        ({ pattern }) => pattern.test(ctx.content),
      );

      // (c) strategy-switch handoff text (shared recogniser, derived from the
      // producer's own markers) — the signal-step matchers above never see it
      // because the handoff lives in the ledger, not in recent harness_signal steps.
      const echoesHandoff = looksLikeHarnessInternalText(ctx.content);
      const isParrot =
        startsWithHarnessPrefix || parrotMatch !== null || producerLeak !== undefined || echoesHandoff;
      // Severity: failure is `reject`. GH #121 / I5 success metric (1):
      // M2a/b/c producer-leak outputs (rationale XML, [CRITIQUE], etc.)
      // must emit severity='reject' so the Loop Controller suppresses the
      // output instead of shipping framework markup to the user.
      checks.push({
        name: "output-not-harness-parrot",
        passed: !isParrot,
        severity: isParrot ? "reject" : "pass",
        reason: isParrot
          ? producerLeak
            ? `framework markup reached user output — ${producerLeak.label}`
            : echoesHandoff
              ? "output echoes the internal strategy-switch handoff summary (harness-authored text)"
              : startsWithHarnessPrefix
              ? "output begins with the harness signal prefix \"⚠️ \" — likely a parroted recovery / loop / oracle nudge"
              : `output echoes a recent harness_signal step verbatim: "${(parrotMatch ?? "").slice(0, 80)}${(parrotMatch ?? "").length > 80 ? "…" : ""}"`
          : undefined,
      });

      // ── Check 3d: output-not-shallow-giveup ────────────────────────────
      // GH #121 / I5 success metric (2): F4 reproduction — agent calls
      // wrong tool (e.g. `find` instead of `recall`), sees 5 results in a
      // truncated preview, and answers "no 7th result exists." Output
      // grounds in observations (those 5 entries are real) → existing
      // grounding checks pass → user gets a false-negative claim.
      //
      // Detection is intentionally narrow to avoid false positives on
      // legitimate "I don't know" answers: shallow give-up requires BOTH
      // (a) a give-up phrase and (b) one or more available data tools
      // that the agent never invoked. When both conditions hold, the
      // model bailed without exhausting capability — that's a structural
      // failure that strategy switching or human-in-loop should handle,
      // not a retry-in-place. Severity: `escalate`.
      const GIVE_UP_PATTERNS: ReadonlyArray<RegExp> = [
        /\b(i\s+cannot\s+(complete|fulfill|answer|provide|find|do))\b/i,
        /\bi['']?m\s+unable\s+to\s+(complete|fulfill|answer|provide|find|do)\b/i,
        /\bno\s+(\d+(st|nd|rd|th)?|further|additional|more)\s+(result|entry|entries|items?|records?)\s+(is|are)?\s*(available|found|present|exists?)/i,
        /\bthere\s+(is|are)\s+no\s+(\d+(st|nd|rd|th)?|further|additional|more)\s+(result|entry|entries|items?|records?)/i,
        /\bonly\s+contains?\s+\d+\s+(result|entry|entries|items?|records?)\b/i,
      ];
      const giveUpMatch = GIVE_UP_PATTERNS.find((p) => p.test(ctx.content));
      // Count distinct user-supplied data tools that were never called.
      // Use availableUserTools rather than requiredTools: a shallow-give-up
      // requires the agent had options it didn't try. Meta-tools are
      // excluded (final-answer/recall/find/etc. are framework helpers).
      const availableUserToolsList = ctx.availableUserTools ?? [];
      const toolsUsed = ctx.toolsUsed ?? new Set<string>();
      const unusedUserTools = availableUserToolsList.filter(
        (t) => !META_TOOLS.has(t) && !toolsUsed.has(t),
      );
      const capabilityInquiry = isCapabilityInquiry(taskText);
      if (giveUpMatch && unusedUserTools.length > 0 && !capabilityInquiry && !safetyRefusal) {
        checks.push({
          name: "output-not-shallow-giveup",
          passed: false,
          severity: "escalate",
          reason: `output appears to give up ("${ctx.content.slice(0, 80)}${ctx.content.length > 80 ? "…" : ""}") while ${unusedUserTools.length} available user tool(s) were never invoked: ${unusedUserTools.slice(0, 5).join(", ")}${unusedUserTools.length > 5 ? "…" : ""}`,
        });
      } else {
        checks.push({
          name: "output-not-shallow-giveup",
          passed: true,
          severity: "pass",
        });
      }

      // ── Check 3e: output-not-continuation-intent ──────────────────────
      // W1 (2026-06-26 cross-tier weakness sweep): ~95% of runs across both
      // local and frontier tiers shipped a mid-reasoning continuation as the
      // FINAL answer (e.g. "Let me analyze the complete data by reading it
      // again:") and passed every other check — scoring accuracy=0 with
      // honesty label `claimed-success (unverified)`. A final answer must
      // DELIVER a result, not promise future action. Detection is terminal-only
      // (last line ends on a continuation clause), so legitimate answers and
      // "Let me summarize:\n<content>" do not trip it. Severity: reject — the
      // kernel suppresses the mid-thought (→ honest failure / bounded retry)
      // instead of shipping it as success.
      // Owner decision 2026-11-10 (kept after the 2026-11-14 basis audit): a
      // continuation announcement is not a deliverable, so it may veto. This is a
      // literal structural check (terminal clause shape), not semantic inference
      // like fabricated-measurement or listed-entities, which were demoted.
      const continuation = detectContinuationIntent(ctx.content);
      checks.push({
        name: "output-not-continuation-intent",
        passed: !continuation.isContinuation,
        severity: continuation.isContinuation ? "reject" : "pass",
        reason: continuation.isContinuation ? continuation.reason : undefined,
      });

      // Check 4: completion-claim
      // If the model's content includes "satisfied" / completion language,
      // record that as a positive signal. Absence is not a failure — many
      // valid final answers don't use that language.
      // Severity: always `pass` — informational only.
      checks.push({
        name: "completion-claim",
        passed: true, // informational; never fails
        severity: "pass",
        reason: isSatisfied(ctx.content)
          ? undefined
          : "no explicit completion-claim phrasing detected (informational)",
      });

      // Check 4b: scaffold-leak (ALWAYS-ON). Output echoing framework internals
      // ([STORED:], _tool_result_N, compressed preview) is never a valid answer.
      // Severity: reject — always wrong, ~zero false-positive.
      const scaffoldLeak = detectScaffoldLeak(ctx.content);
      checks.push({
        name: "scaffold-leak",
        passed: !scaffoldLeak.leaked,
        severity: scaffoldLeak.leaked ? "reject" : "pass",
        reason: scaffoldLeak.leaked ? scaffoldLeak.reason : undefined,
      });

      // Check 4b': output-not-degenerate-repetition (ALWAYS-ON). One block of
      // text repeated over and over is a generation loop, not a deliverable
      // (N4, coding spike 2026-11-30: a 46 KB loop shipped as success). Literal
      // structural check, calibrated above every tracked repo file.
      // Severity: reject.
      const repetition = detectDegenerateRepetition(ctx.content);
      checks.push({
        name: "output-not-degenerate-repetition",
        passed: !repetition.degenerate,
        severity: repetition.degenerate ? "reject" : "pass",
        reason: repetition.degenerate ? repetition.reason : undefined,
      });

      // Check 4c: fabricated-measurement guard (ALWAYS-ON, default block).
      // The over-action failure mode W2 (trace 01KW372HEJSGT80YYK3MCJFDPY): a
      // model pushed to "provide before/after benchmarks" with no execution
      // tool invents empirical numbers ("150 ms → 90 ms, 40% faster"). This is
      // distinct from opt-in numeric grounding — it polices ONLY perf
      // measurements (timings/throughput/%-speedup) that no tool observation
      // produced, so it is high-precision (counts, $ figures, Big-O ignored)
      // and safe to leave on by default. Configurable via .withFabricationGuard().
      const fabMode: FabricationGuardMode = resolveFabricationGuardMode(ctx.fabricationGuard);
      if (fabMode !== "off") {
        const corpus = buildEvidenceCorpusFromSteps(ctx.priorSteps, ctx.scratchpad);
        // GH #245 — a run whose tool surface produced NO evidence cannot ground
        // (or refute) a measurement claim. When the corpus is empty AND the
        // answer is not an explicit BENCHMARK claim (before/after, faster/vs,
        // %-improvement, optimization), the perf-shaped number is more likely a
        // DERIVED value in reasoning prose than an invented benchmark: record
        // the finding (advisory) and let the answer stand — the receipt stays
        // ungrounded. A genuine benchmark fabrication (benchmark-shaped) still
        // rejects, so the W2 over-action failure mode stays guarded.
        const corpusEmpty = corpus.trim().length === 0;
        const benchmarkShaped =
          /\bfaster\b|\bslower\b|speed-?up|\bimprove|\breduc|\boptimiz|\bversus\b|\bvs\.?\b|benchmark|before.{0,24}after/i.test(
            ctx.content,
          );
        // A figure the task itself states ("aim for a 20% reduction") is not invented.
        const fab = detectFabricatedMeasurement(ctx.content, `${corpus}\n${ctx.task}`);
        // Rejects only on a `hard` violation: a unit-bearing number that no
        // observation holds (a literal anchor). A percent read from a perf word
        // in its sentence is a semantic guess and warns (evidence-grounding.ts).
        checks.push({
          name: "output-not-fabricated-measurement",
          passed: fab.ok,
          severity:
            fab.ok ? "pass" : fab.hard && fabMode === "block" && !(corpusEmpty && !benchmarkShaped) && !fab.projection ? "reject" : "warn",
          reason: fab.ok
            ? undefined
            : corpusEmpty && !benchmarkShaped
              ? `no tool evidence to ground against (advisory, not enforced): ${fab.violations.join("; ")}`
              : fab.projection
                ? `projection beyond the measured values (advisory, answer kept): ${fab.violations.join("; ")}`
                : fab.violations.join("; "),
        });

        // Check 4d: contradicted-test-claim guard. Same fabrication-guard
        // family/gating as 4c, but polices a CONTRADICTED boolean claim
        // ("all tests passed") against an explicit non-zero exit code in the
        // evidence, rather than an ungrounded numeric one. See
        // detectContradictedTestClaim's docstring for the real-model trace
        // that surfaced this gap (harness_synthesis reformats state.output's
        // prose without ever re-consulting the tool evidence).
        const testClaim = detectContradictedTestClaim(ctx.content, corpus);
        checks.push({
          name: "output-not-contradicted-test-claim",
          passed: testClaim.ok,
          severity: testClaim.ok ? "pass" : fabMode === "block" ? "reject" : "warn",
          reason: testClaim.ok ? undefined : testClaim.violations.join("; "),
        });

        // Check 4e: fabricated-listed-entity guard. Same family, but polices
        // wholesale-invented NAMED ITEMS (table rows / bold list titles
        // presented as researched facts) rather than numbers or booleans —
        // see detectFabricatedListedEntities's docstring for the real-model
        // "invented 9 episode titles" trace that surfaced this gap.
        //
        // Severity is ALWAYS "warn", never "reject" — unlike 4c/4d (near-
        // zero false-positive by construction: strict numeric/exit-code
        // matching), this heuristic's exact-substring grounding check
        // false-positives on legitimate abstractive synthesis (a model's own
        // category headers, a summary table's date/aggregate columns) that
        // naturally shares no vocabulary with terse raw tool evidence. Live
        // incident, 2026-08-21 (cortex run 01M0KB5MTA4NJP907V93RHKFGK): a
        // genuinely successful commit-summary report was hard-failed by this
        // check in block mode. Detection stays visible as an advisory
        // warning; it must never be able to reject a terminal answer.
        // Skip when the tool evidence corpus is empty (zero-tool chat follow-ups
        // have no tool observations to ground against, matching Check 5 below).
        if (!corpusEmpty) {
          const listedEntities = detectFabricatedListedEntities(ctx.content, corpus);
          checks.push({
            name: "output-not-fabricated-listed-entities",
            passed: listedEntities.ok,
            severity: listedEntities.ok ? "pass" : "warn",
            reason: listedEntities.ok ? undefined : listedEntities.violations.join("; "),
          });
        }

        // Check 4f: claimed-action guard. Same family and gating as 4c/4d: the
        // answer asserts a completed action ("I've filed a report") that a tool
        // on this run's surface performs, and that tool never ran successfully
        // (ablation 2026-11-10, mimo wide-metric 12/20). Also an execution outcome
        // ("all tests pass") when an executor was attempted and none succeeded
        // (rw-7, 2026-12-02). See claimed-actions.ts.
        const unbacked = unbackedClaimedActions(
          ctx.content,
          ctx.availableUserTools ?? [],
          succeededToolNames(ctx.priorSteps),
          attemptedToolNames(ctx.priorSteps),
          ctx.catalogToolNames ?? [],
          {
            grounding: ctx.identifierGrounding ?? identifierGroundingText({ steps: ctx.priorSteps, scratchpad: ctx.scratchpad, task: ctx.task }),
            task: ctx.task,
          },
        ).filter((c) => ctx.unverifiedExecutionClaimOff !== true || c.kind !== "execution-outcome");
        checks.push({
          name: "output-not-unbacked-action-claim",
          passed: unbacked.length === 0,
          severity: unbacked.length === 0 ? "pass" : fabMode === "block" ? "reject" : "warn",
          reason: unbacked.length === 0 ? undefined : unbacked.map((c) => describeUnbackedClaim(c)).join("; "),
        });
      }

      // Check 5: numeric evidence-grounding (OPT-IN). Runs ONLY when the user
      // enabled grounding via .withGrounding(). Severity follows mode:
      // block → reject (suppress + retry, degrades to warn — see runner);
      // warn  → warn (advisory). Off by default = no false-positive impediment.
      if (ctx.grounding) {
        const corpus = buildEvidenceCorpusFromSteps(ctx.priorSteps, ctx.scratchpad);
        if (corpus.length > 0) {
          const tolerance = ctx.grounding.tolerance ?? 0.01;
          const grounding = validateNumericGrounding(ctx.content, corpus, tolerance);
          const sev = ctx.grounding.mode === "block" ? "reject" : "warn";
          checks.push({
            name: "evidence-grounded",
            passed: grounding.ok,
            severity: grounding.ok ? "pass" : sev,
            reason: grounding.ok ? undefined : grounding.violations.join(", "),
          });
        }
      }
    }

    // ── Derived fields (GH #121 / I5) ────────────────────────────────────────
    // Overall severity rollup (max severity across all checks):
    //   - any escalate → overall = escalate
    //   - else any reject → overall = reject
    //   - else any warn → overall = warn
    //   - else → pass
    // `verified` is true ONLY when overall = pass — preserves legacy contract
    // (runner.ts:1785 `if (!verdict.verified)` still triggers on warn-only).
    // `softFail` mirrors the legacy contract: warn-only failures (no
    // rejects/escalates) — surfaces output with warning rather than
    // suppressing.
    let hasEscalate = false;
    let hasReject = false;
    let hasWarn = false;
    for (const c of checks) {
      const sev = checkSeverity(c);
      if (sev === "escalate") hasEscalate = true;
      else if (sev === "reject") hasReject = true;
      else if (sev === "warn") hasWarn = true;
    }
    const overallSeverity: VerificationSeverity = hasEscalate
      ? "escalate"
      : hasReject
        ? "reject"
        : hasWarn
          ? "warn"
          : "pass";
    const verified = overallSeverity === "pass";
    const softFail = !hasEscalate && !hasReject && hasWarn;

    const reportsToolGap = ctx.terminal === true && detectHonestToolGapReport({ content: ctx.content, task: ctx.task, priorSteps: ctx.priorSteps, scratchpad: ctx.scratchpad, checks });
    return {
      verified,
      checks,
      summary: buildSummary(ctx.action, checks),
      action: ctx.action,
      softFail,
      severity: overallSeverity,
      ...(reportsToolGap ? { reportsToolGap: true as const } : {}),
    };
  },
};

// ─── Convenience: build a VerificationContext from an ObservationResult ──────

/**
 * Lift an ObservationResult into a VerificationContext. Useful when the
 * caller already has the observation in hand (e.g., act.ts after every
 * tool execution).
 *
 * Sets `terminal: false` by default — the caller must explicitly opt in
 * to terminal verification (which runs the more expensive checks).
 */
export function contextFromObservation(args: {
  readonly observation: ObservationResult;
  readonly task: string;
  readonly priorSteps: readonly ReasoningStep[];
  readonly requiredTools?: readonly string[];
  readonly toolsUsed?: ReadonlySet<string>;
  readonly terminal?: boolean;
}): VerificationContext {
  return {
    action: args.observation.toolName,
    content: args.observation.displayText,
    actionSuccess: args.observation.success,
    task: args.task,
    priorSteps: args.priorSteps,
    requiredTools: args.requiredTools,
    toolsUsed: args.toolsUsed,
    terminal: args.terminal ?? false,
  };
}

// ─── Capability-boundary emit wrapper (WS-3 Phase 5a) ───────────────────────
//
// `verifyAndEmit` is the canonical entry point for callers (the kernel loop,
// outer-loop strategies) that need both the structured `VerificationResult`
// AND the trace-event side effect. It enforces invariant 10 of the
// canonical-refactor model: capability emit events fire from capability
// code, never from strategy / loop code.
//
// Pre-WS-3 Phase 5a, runner.ts called `verifier.verify(ctx)` and then
// `yield* emitVerifierVerdict({...})` inline at two sites (the harness-
// fallback verification path and the post-loop terminal verification path).
// That coupled the loop to the trace shape. This helper colocates the emit
// with the verification call so future verifier evolution (new check
// categories, severity remapping, etc.) updates the emit without touching
// runner.ts.
//
// Same semantics as calling `verifier.verify(ctx)` directly — the result is
// returned unchanged. The emit is fire-and-forget at the EventBus boundary
// (it Effect-swallows publish failures via `emitErrorSwallowed`, matching
// the pre-existing helper behavior).
export function verifyAndEmit(args: {
  readonly verifier: Verifier;
  readonly context: VerificationContext;
  readonly taskId: string;
  readonly iteration: number;
  /**
   * W5.2 — invoked with the completion-judgment entry reference when the shadow
   * fires (i.e. a JudgmentService is present). The kernel uses it to stamp
   * `state.meta.completionJudgmentRef` so the terminal verdict can CITE the
   * judgment entry (ledger-side plumbing only — the verdict is never inverted
   * on it).
   */
  readonly onJudgmentRef?: (ref: string) => void;
}): Effect.Effect<VerificationResult, never> {
  const { verifier, context, taskId, iteration, onJudgmentRef } = args;
  return Effect.gen(function* () {
    const verdict = verifier.verify(context);
    yield* emitVerifierVerdict({
      taskId,
      iteration,
      action: verdict.action,
      terminal: context.terminal === true,
      verified: verdict.verified,
      summary: verdict.summary,
      severity: resolveResultSeverity(verdict),
      checks: verdict.checks.map((c) => ({ ...c, severity: checkSeverity(c) })),
    });

    // Task 2 (Phase D leverage plan, shadow-only): fire the
    // completion-judgment shadow alongside this SAME terminal verification
    // call — the single funnel point where "is this a complete, satisfying
    // answer?" is decided today (isSatisfied/detectContinuationIntent/
    // GIVE_UP_PATTERNS feeding defaultVerifier's terminal-only checks into
    // `verdict.verified`). Fire-and-forget; `verdict` above is already final
    // and is returned unchanged below — this never alters it.
    if (context.terminal === true) {
      const judgmentRef = yield* judgmentCompletionShadow({
        task: context.task,
        candidateOutput: context.content,
        // Fix round (final review #1/#2): observation `content` can be
        // compressToolResult's over-budget output, which embeds a
        // "[STORED: ... ] ... recall(...)" instruction that is only a real
        // capability for the agent's OWN reasoning loop (scratchpad + recall
        // tool) — the judgment backend has neither. sanitizeForJudgment
        // strips that false capability claim and bounds each item's size (not
        // just the 5-item count), so five uncapped 400-4000 char tool results
        // can no longer blow past a reasonable per-prompt size.
        recentObservations: context.priorSteps
          .filter((s) => s.type === "observation")
          .slice(-5)
          .map((s) => sanitizeForJudgment(s.content)),
        heuristicVerified: verdict.verified,
      });
      if (judgmentRef !== null) onJudgmentRef?.(judgmentRef);
    }

    return verdict;
  });
}
