/**
 * Result-boundary verification — the ONE place every run passes through.
 *
 * The terminal verifier ran only inside the react kernel. Strategy paths
 * (blueprint / plan-execute / tree-of-thought / reflexion / code-action) and
 * the engine's inline loop shipped their answers UNVERIFIED: `rax:diagnose`
 * reported "0 verifier verdicts" on every strategy trace and
 * `receipt.verifierVerdict` had no writer there (2026-07-11/12 probe fleet).
 *
 * This module runs the pure, deterministic `defaultVerifier` once at the
 * result boundary, for every path. It is an AUTHORITY-BOUNDED consumer
 * (north-star spec §3):
 *   - it NEVER upgrades anything — `verified` cannot make a bad run good;
 *   - a `reject`/`escalate` verdict CAPS the receipt verdict (mirrors the
 *     deliverable cap, e247e6b8) and names itself in `verificationWarning`;
 *   - `success` is left alone. The checks that fire here (scaffold-leak,
 *     harness-parrot, continuation-intent, fabricated-measurement) are
 *     output-quality signals; flipping success on them is a behavior change
 *     that needs its own ablation. The receipt tells the truth today.
 *
 * Pure + cheap: no LLM, no I/O — a lexical/structural pass over the run's own
 * ledger. Runs on every result. It is NOT idempotent with the kernel's verdict:
 * the boundary's ledger lacks the kernel's scratchpad (stored tool results are
 * only compressed previews), so a recompute can disagree with the kernel on the
 * same answer. When the kernel stamped its terminal verdict
 * (`extensions.kernelVerdict`) for byte-identical output, this boundary REUSES
 * that verdict instead of recomputing; it recomputes only for non-kernel paths
 * or when the shipped output differs from the verified one.
 */
import { Effect } from "effect";
import {
  defaultVerifier,
  hashVerifiedOutput,
  isKernelVerdict,
  type KernelVerdict,
  type ReasoningStep,
  type VerificationResult,
} from "@reactive-agents/reasoning";
import {
  checkSemanticEntropy,
  checkNli,
} from "@reactive-agents/verification";
import { EventBus, emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { ReactiveAgentsConfig } from "../../types.js";

export interface ResultVerificationArgs {
  readonly config: ReactiveAgentsConfig;
  readonly taskId: string;
  readonly task: string;
  readonly output: string;
  /** Did the run succeed (pre-verification)? */
  readonly success: boolean;
  readonly steps: readonly ReasoningStep[];
  /** Tool names actually used (substantive + meta). */
  readonly toolsUsed: ReadonlySet<string>;
  /** The kernel's raw termination reason, when the path preserved one. */
  readonly terminatedBy?: string;
  /**
   * The ENGINE's loop counter. It over-counts the kernel's iterations (it
   * also ticks for retries/strategy passes), so it is only an UPPER BOUND for
   * the verdict's trace stamp; see `kernelIterationOf`.
   */
  readonly iteration: number;
  /**
   * The kernel's EXACT final iteration (`metadata.extensions.kernelIteration`).
   * When present it stamps the verdict directly; the step-count approximation
   * in `kernelIterationOf` is only the fallback for paths that supplied none.
   */
  readonly kernelIteration?: number;
  /**
   * The kernel's stamped terminal verdict (`metadata.extensions.kernelVerdict`).
   * Reused verbatim when `outputHash` equals the sha256 of the shipped output.
   */
  readonly kernelVerdict?: KernelVerdict;
  /**
   * The answer was REPLAYED from the semantic cache — nothing executed. The
   * verifier declines rather than passing vacuously; see the note at the guard.
   */
  readonly replayed?: boolean;
  /**
   * The run PAUSED at an approval gate or a pending interaction (set by
   * `boundaryRunArgs`). A pause has not ended, so there is no answer to judge.
   */
  readonly paused?: boolean;
  /**
   * A prior rejection reason from the kernel's own verification (FM-4 part 2).
   * When present and more specific than the boundary verifier's findings,
   * this takes precedence over generic reasons like "action-success".
   */
  readonly priorRejectionReason?: string;
}

/**
 * The iteration this boundary verdict is stamped at: the kernel's own final
 * iteration, approximated by its `thought` step count (one per iteration),
 * capped by the engine counter. Falls back to the engine counter when the path
 * left no steps (inline loop). Never exceeds the engine counter.
 */
export const kernelIterationOf = (
  steps: readonly ReasoningStep[],
  engineIteration: number,
): number => {
  const thoughts = steps.filter((s) => s.type === "thought").length;
  return thoughts > 0 ? Math.min(thoughts, engineIteration) : engineIteration;
};

/** Spread-ready `{ kernelIteration }` from the strategy result's `metadata.extensions.kernelIteration` (number only; else `{}`). */
export const kernelIterationArg = (
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
): { readonly kernelIteration?: number } => {
  const k = metadata?.extensions?.["kernelIteration"];
  return typeof k === "number" && Number.isFinite(k) ? { kernelIteration: k } : {};
};

type Severity = "pass" | "warn" | "reject" | "escalate";
const SEVERITIES: readonly Severity[] = ["pass", "warn", "reject", "escalate"];
const isSeverity = (v: unknown): v is Severity =>
  typeof v === "string" && (SEVERITIES as readonly string[]).includes(v);

/**
 * Spread-ready `{ kernelVerdict }` from `metadata.extensions.kernelVerdict`
 * (the reasoning package's stamp; a malformed shape is ignored, so the boundary
 * recomputes; else `{}`).
 */
export const kernelVerdictArg = (
  metadata: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
): { readonly kernelVerdict?: KernelVerdict } => {
  const kv: unknown = metadata?.extensions?.["kernelVerdict"];
  return isKernelVerdict(kv) ? { kernelVerdict: kv } : {};
};

/** Worst severity among checks (`escalate` > `reject` > `warn` > `pass`); a check without one derives from `passed`. */
const worstSeverity = (
  checks: ReadonlyArray<{ readonly passed: boolean; readonly severity?: Severity }>,
): Severity =>
  checks.reduce<Severity>((worst, c) => {
    const s: Severity = c.severity ?? (c.passed ? "pass" : "reject");
    return SEVERITIES.indexOf(s) > SEVERITIES.indexOf(worst) ? s : worst;
  }, "pass");

/** Verification-package Tier-1 pure-compute checks (shadow; never enforced). */
const tier1ShadowChecks = (output: string, task: string) =>
  Effect.all([checkSemanticEntropy(output, task), checkNli(output, task)], {
    concurrency: 2,
  }).pipe(
    Effect.map(([entropyResult, nliResult]) => [
      {
        name: "tier1-semantic-entropy",
        passed: entropyResult.passed,
        ...(entropyResult.details !== undefined ? { reason: entropyResult.details } : {}),
      },
      {
        name: "tier1-nli",
        passed: nliResult.passed,
        ...(nliResult.details !== undefined ? { reason: nliResult.details } : {}),
      },
    ]),
  );

export interface ResultVerificationOutcome {
  readonly result: VerificationResult;
  /** pass | warn | reject | escalate — lands on receipt.verifierVerdict. */
  readonly verdict: string;
  /** Present when the verifier rejected/escalated — the named reason. */
  readonly warning?: string;
  readonly failedChecks: readonly string[];
  readonly emptyFailure?: boolean;
}

export interface AttachedBoundaryVerifierVerdict {
  readonly verified: boolean;
  readonly failedChecks: readonly string[];
  readonly rejectedEarlyStop?: true;
  readonly rejectedHarnessDeliverable?: true;
}

const attachedBoundaryVerdicts = new WeakMap<object, AttachedBoundaryVerifierVerdict>();

export function attachBoundaryVerifierVerdict(
  result: object,
  verdict: AttachedBoundaryVerifierVerdict,
): void {
  attachedBoundaryVerdicts.set(result, verdict);
}

export function readBoundaryVerifierVerdict(
  result: object | undefined,
): AttachedBoundaryVerifierVerdict | undefined {
  return result !== undefined ? attachedBoundaryVerdicts.get(result) : undefined;
}

/**
 * Verify the shipped answer. Returns the verdict + (on failure) the reason,
 * so the caller can stamp the receipt and the result metadata. Never throws.
 *
 * Empty output splits on `success`:
 *   - a SUCCESSFUL run with empty output short-circuits to `undefined` (the
 *     empty-output invariant already owns that case);
 *   - a FAILED run ships empty output BY CONTRACT (2026-11-10: the cause rides
 *     `result.error`, never the answer). It still gets a verdict — skipping it
 *     would erase the runtime verdict event and `receipt.verifierVerdict` from
 *     every failed run. The verdict is `reject` on `action-success`; the
 *     contractual empty answer is not reported as a separate finding, and the
 *     Tier-1 shadow checks are skipped (there is no text to judge).
 */
export const verifyResultBoundary = (
  args: ResultVerificationArgs,
): Effect.Effect<ResultVerificationOutcome | undefined, never> =>
  Effect.gen(function* () {
    const emptyOutput = args.output.trim().length === 0;
    if (emptyOutput && args.success) return undefined;
    const emptyFailure = emptyOutput && !args.success;

    // A REPLAY IS NOT VERIFIABLE. Every check this verifier runs detects a
    // PROBLEM in the run's own record — scaffold leak, harness parrot,
    // mid-thought continuation, fabricated measurement. A semantic-cache hit
    // short-circuits the agent loop (no LLM call, no tool dispatch, no steps),
    // so the verifier finds no problem in a record that does not exist and
    // returns `pass`. That is a vacuous pass: it certifies nothing was wrong
    // with evidence it never had.
    //
    // Measured before the fix: the cache hit shipped `verifierVerdict: "pass"`
    // at confidence 0.8 while the run that actually wrote the file shipped
    // `escalate` at 0.6. A consumer gating on the verdict would accept the
    // replay and reject the grounded run. Declining leaves `verifierVerdict`
    // ABSENT, which the receipt documents as "unverified", never as "clean".
    //
    // Gated on the REPLAY signal specifically, not on `steps.length === 0`. An
    // earlier draft used the empty ledger as the proxy and broke two legitimate
    // cells: a bare-builder inline run answering from the model's own knowledge
    // also reaches this boundary with no steps, and it genuinely was verified —
    // a model did produce that answer and the lexical checks apply to it. Only
    // a run where nothing executed at all is unverifiable.
    if (args.replayed === true) return undefined;

    // A PAUSE IS NOT AN ANSWER. A run waiting on an approval or a question has
    // not ended: its output is the pause sentinel and `success` is false only
    // because nothing has finished yet. Judging it recorded a failing
    // `action-success` verdict on every pause (Cortex audit 2026-12-01, 42
    // paused segments), so trace readers counted waiting runs as failures. The
    // resumed run is verified when it actually ends.
    if (args.paused === true) return undefined;

    // REUSE THE KERNEL'S VERDICT when it judged these exact bytes. The kernel
    // verified with its scratchpad in hand; this boundary only has the step
    // ledger, where stored tool results are compressed previews, so a
    // recompute flags evidence-grounding checks the kernel passed (live run:
    // kernel verified:true, boundary verified:false on the same answer). A
    // sanitized or replaced output hashes differently and is recomputed. A
    // failed run is always recomputed (the kernel verified with
    // `actionSuccess: true`, so its verdict says nothing about `success`), and so
    // is a `reject` or `escalate` stamp (the gate may have accepted that output
    // through a disposition the stamp does not carry, e.g. a grounding degrade).
    const stamped = args.kernelVerdict;
    const reuse =
      stamped !== undefined &&
      args.success &&
      !emptyOutput &&
      (stamped.severity === "pass" || stamped.severity === "warn") &&
      stamped.outputHash === hashVerifiedOutput(args.output);

    const result: VerificationResult =
      reuse && stamped !== undefined
        ? {
            verified: stamped.verified,
            checks: stamped.checks,
            summary: stamped.summary,
            action: "final-answer",
            softFail: stamped.severity === "warn",
            severity: stamped.severity,
          }
        : defaultVerifier.verify({
            action: "final-answer",
            content: args.output,
            actionSuccess: args.success,
            task: args.task,
            priorSteps: args.steps,
            terminal: true,
            toolsUsed: args.toolsUsed,
            ...(args.terminatedBy !== undefined ? { terminatedBy: args.terminatedBy } : {}),
            ...(args.config.requiredTools?.tools
              ? { requiredTools: args.config.requiredTools.tools }
              : {}),
            // The user's own opt-ins ride through verbatim — this boundary does not
            // invent policy (grounding stays default-off; the fabrication guard
            // stays default-block, exactly as `.withGrounding()` /
            // `.withFabricationGuard()` declared).
            ...(args.config.grounding ? { grounding: args.config.grounding } : {}),
            ...(args.config.fabricationGuard !== undefined
              ? { fabricationGuard: args.config.fabricationGuard }
              : {}),
          });

    // Wave 7.4: verification-package Tier-1 pure-compute checks (semantic
    // entropy + NLI, heuristic — no LLM, no I/O) run as ADDITIONAL advisory
    // checks here, at the single result boundary every run passes through.
    // This makes the package SERVE the one gate rather than a parallel stack
    // (the two-verifier drift class dies by construction). SHADOW mode per the
    // lift rule: recorded in the trace event's checks, NEVER enforced — they
    // cannot flip the verdict, only annotate. Enforcement rides a future
    // ablation with measured lift, not this commit.
    const tier1Checks = emptyFailure ? [] : yield* tier1ShadowChecks(args.output, args.task);
    // A failed run's empty answer is the contract, not a finding.
    const boundaryChecks = emptyFailure
      ? result.checks.filter((c) => c.name !== "non-empty-content")
      : result.checks;

    // Trace: this is the event that was missing from every strategy trace.
    // The verdict is stamped `source: "runtime"` so it stays distinguishable
    // from the kernel's in-loop verdict, and at the kernel's final iteration
    // (the engine counter inflated it to 11/15/39 on measured runs).
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag === "Some") {
      yield* busOpt.value
        .publish({
          _tag: "VerifierVerdictEmitted",
          taskId: args.taskId,
          iteration: args.kernelIteration ?? kernelIterationOf(args.steps, args.iteration),
          source: "runtime",
          action: "final-answer",
          terminal: true,
          verified: result.verified,
          summary: result.summary,
          // Worst severity of the verdict's own checks (tier-1 shadow checks
          // are advisory and never count); a stamped verdict carries its own.
          severity: result.severity ?? worstSeverity(boundaryChecks),
          checks: [
            ...boundaryChecks.map((c) => ({
              name: c.name,
              passed: c.passed,
              ...(c.severity !== undefined ? { severity: c.severity } : {}),
              ...(c.reason !== undefined ? { reason: c.reason } : {}),
            })),
            ...tier1Checks,
          ],
          timestamp: Date.now(),
        })
        .pipe(
          Effect.catchAll((err) =>
            emitErrorSwallowed({
              site: "runtime/src/engine/finalize/result-verification.ts:verifier-verdict",
              tag: errorTag(err),
            }),
          ),
        );
    }

    const verdict = result.severity ?? (result.verified ? "pass" : "reject");
    const failed = boundaryChecks.filter((c) => !c.passed && c.reason !== undefined);
    const hasPriorReason =
      args.priorRejectionReason !== undefined &&
      args.priorRejectionReason.trim().length > 0;

    // FM-4 part 2: When the kernel's own verifier found a specific rejection reason
    // (e.g., "scaffold-leak"), prefer that over generic boundary-verifier reasons
    // (e.g., "action-success"). The kernel ran terminal checks; the boundary
    // verifier acts as a safeguard and names itself for clarity when *it* finds
    // something new. Since the kernel already failed the run with a specific reason,
    // that reason is more informative and should lead the warning message.
    //
    // Rationale: The boundary verifier's failure checks (action-success,
    // non-empty-content) are "generic" — they apply to any action. The kernel's
    // verifier ran output-quality checks (scaffold-leak, harness-parrot, etc.)
    // with full context. When the kernel's reason exists, it is more specific and
    // carries more debugging value than re-explaining that the action failed.
    //
    // Edge case: If the boundary verifier found failures beyond action-success
    // (e.g., both action-success and harness-parrot), both should appear. Use the
    // prior reason as the primary explanation and append any boundary-specific
    // findings that aren't action-success.
    const otherFailures = failed.filter((c) => c.name !== "action-success");
    const failureMessage = hasPriorReason
      ? otherFailures.length > 0
        ? `${args.priorRejectionReason}; boundary also detected: ${otherFailures
            .map((c) => `${c.name} — ${c.reason}`)
            .join("; ")}`
        : args.priorRejectionReason
      : failed.map((c) => `${c.name} — ${c.reason}`).join("; ");

    const failedChecks = boundaryChecks.filter((c) => !c.passed).map((c) => c.name);
    return {
      result,
      verdict,
      failedChecks,
      ...(emptyFailure ? { emptyFailure: true } : {}),
      ...(verdict === "reject" || verdict === "escalate"
        ? {
            warning: `Result verification ${verdict}ed: ${failureMessage}`,
          }
        : {}),
    };
  });
