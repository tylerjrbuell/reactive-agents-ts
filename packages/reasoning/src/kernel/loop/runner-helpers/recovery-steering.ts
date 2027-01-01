/**
 * runner-helpers/recovery-steering.ts — Tool-failure recovery + steering guidance.
 *
 * Extracted from `kernel/loop/runner.ts` in WS-6 Phase 2. Used by runKernel
 * when a stall guard fires or the loop detector trips — the runner asks
 * `getToolFailureRecovery()` whether failed tool paths still have viable
 * alternatives, then `buildRecoverySteeringGuidance()` formats a user-facing
 * nudge that re-points the model at an alternate path. Policy refusals
 * (block/allowlist/sandbox/path-traversal — 2026-10-23 fix B) are the
 * exception: rotation cannot lift a denial, so those steer the model at the
 * denied tool's own remedy instead.
 */

import {
  type KernelState,
  type KernelInput,
} from "../../../kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../../types/index.js";
import {
  effectiveMissingRequired,
  type ToolEvidence,
} from "../../../kernel/capabilities/verify/requirement-state.js";
import {
  META_TOOLS as RUNNER_META_TOOLS,
  HARNESS_PSEUDO_TOOLS,
  GUARD_OBSERVATION_TAG,
} from "../../../kernel/state/kernel-constants.js";
import { canSubstitute } from "./tool-substitution.js";
import { brokenTools, type BrokenTool } from "./tool-health.js";
import { isArgumentValidationError } from "../../capabilities/act/recovery-hint.js";
import {
  decideToolRecovery,
  resolveToolRecovery,
  toolRecoveryText,
  type ToolRecoveryDecision,
  type ToolRecoveryFacts,
} from "../../state/tool-recovery.js";

export type ToolFailureRecovery = {
  readonly failedUnresolved: readonly string[];
  readonly alternativeCandidates: readonly string[];
  /**
   * Subset of `failedUnresolved` whose most-recent failure observation looks
   * like a TOOL-POLICY refusal (block / allowlist / sandbox / path-traversal /
   * permission-denied families). 2026-10-23 recovery-steering fix (B): the
   * alternate-path rotation was designed for wrong-guess path errors — a
   * policy-blocked tool cannot be remedied by ANY other tool, so the steer
   * must never name an alternate when a refusal is what is still unresolved
   * (3/6 probe runs named the old "Try an alternate path now: file-read"
   * advice on a blocked file-write actively confusing).
   */
  readonly policyBlocked?: readonly string[];
  /** Truncated refusal text per policy-blocked tool — the tool's own remedy re-surfaced by the steer. */
  readonly policyErrors?: Readonly<Record<string, string>>;
  /**
   * Subset of `failedUnresolved` that is persistently failing ({@link brokenTools}:
   * >= BROKEN_TOOL_STREAK consecutive failures), with the alternate that already
   * succeeded when the run has routed around it. The steer must never say
   * "retry" for these.
   */
  readonly broken?: readonly BrokenTool[];
  /**
   * Subset of `failedUnresolved` whose most-recent failure rejected the call's
   * ARGUMENTS ({@link isArgumentValidationError}). The tool works; the
   * arguments do not fit it. Such a tool never seeds `alternativeCandidates`:
   * recorded run 01M8QTCZ80WW9NVSETNA2QCXP3 (2026-12-01) was steered from a
   * rejected notion-create-pages call to notion-update-page, which cannot create.
   */
  readonly argumentRejected?: readonly string[];
  /** Subset of `failedUnresolved` whose most-recent failure never ran (`ObservationResult.notExecuted`). */
  readonly notExecuted?: readonly string[];
  /** Consecutive executed failures per failed tool since its last success (absent = 1). */
  readonly repeats?: Readonly<Record<string, number>>;
};

export type RecoverySteeringKind = "stall" | "loop";

// ─── Policy-denial classification (2026-10-23, fix B) ─────────────────────────
//
// Conservative denial-family matcher over the failed observation's error text,
// grounded in the actual message shapes this framework produces:
//   - `[Tool "x" is forbidden by contract — blocked.]` /
//     `[Tool "x" is not in allowedTools — blocked. Allowed: ...]` (act/tool-observe.ts)
//   - `Path traversal detected: ... outside the working root ...` (tools
//     file-operations/grep confinePath)
//   - `rm is blocked — ...` allowlist reasons (tools shell-execution)
// Transient/ordinary failures deliberately do NOT match: "connection refused",
// ENOENT, timeouts — those keep the pre-fix rotation/retry steering.

const POLICY_DENIAL_PATTERN =
  /(?:\b(?:blocked|forbidden|sandbox)\b|\bnot allowed\b|allow(?:list|edtools?)\b|path traversal|permission denied|outside the working root)/i;

// A tool's own error class wins over a policy word elsewhere in the text: a
// missing file, an unknown resource or a code traceback is the call's error,
// not a denial (guard no-harm audit 2026-12-02, F1: qwen3:4b run 01M8TFTE84MG's
// `FileNotFoundError ... (host sandbox only)` hint matched `sandbox`, and the
// steer said "code-execute was refused by tool policy").
const TOOL_ERROR_PATTERN =
  /\b(?:no such file|enoent|filenotfounderror|not found|does not exist|traceback)\b/i;

const POLICY_ERROR_EXCERPT_CHARS = 240;

/**
 * True when a failed tool observation's error text indicates a TOOL-POLICY
 * refusal (block / allowlist / sandbox / path-traversal / permission family)
 * rather than a retryable/rotatable failure. Used by the recovery steer to
 * pick the policy arm that never names an alternate tool.
 */
export function isPolicyDeniedToolError(text: string): boolean {
  return POLICY_DENIAL_PATTERN.test(text) && !TOOL_ERROR_PATTERN.test(text);
}

export function buildRecoverySteeringGuidance(
  recovery: ToolFailureRecovery,
  failureRecoveryRedirects: number,
  maxFailureRecoveryRedirects: number,
  kind: RecoverySteeringKind,
): string {
  const facts = recoveryFactsOf(recovery);
  return toolRecoveryText(
    decideToolRecovery(facts),
    facts,
    kind,
    recoveryProgress(failureRecoveryRedirects, maxFailureRecoveryRedirects),
  );
}

/**
 * The kernel steer's contribution to this turn's one recovery decision,
 * folded with whatever the RI controller already contributed this turn
 * (`state.pendingGuidance.toolRecovery`). Write it with the
 * `{ kind: "toolRecovery", decision }` guidance signal.
 */
export function steerRecoveryDecision(
  state: Pick<KernelState, "pendingGuidance">,
  recovery: ToolFailureRecovery,
  failureRecoveryRedirects: number,
  maxFailureRecoveryRedirects: number,
  kind: RecoverySteeringKind,
  focus?: RecoveryFocus,
): ToolRecoveryDecision {
  return resolveToolRecovery(state.pendingGuidance?.toolRecovery, {
    facts: recoveryFactsOf(recovery, focus),
    source: "kernel-steer",
    trigger: kind,
    progress: recoveryProgress(failureRecoveryRedirects, maxFailureRecoveryRedirects),
  });
}

/** The tool a steer is about when its trigger names one (the repeated-failure redirect), and its streak. */
export interface RecoveryFocus {
  readonly tool: string;
  readonly repeats: number;
}

/** The redirect counter the kernel steer shows, e.g. `(1/2)`. */
export function recoveryProgress(failureRecoveryRedirects: number, maxFailureRecoveryRedirects: number): string {
  return `(${failureRecoveryRedirects}/${maxFailureRecoveryRedirects})`;
}

/**
 * The scan's facts about the tool the steer is about, for the one recovery
 * decision (state/tool-recovery.ts). The tool is the policy-refused one, else
 * the persistently failing one, else the first unresolved failure (fix B
 * order: a policy refusal is never steered to an alternate tool).
 */
export function recoveryFactsOf(recovery: ToolFailureRecovery, focus?: RecoveryFocus): ToolRecoveryFacts {
  const dead = recovery.broken?.[0];
  const tool =
    focus?.tool ?? recovery.policyBlocked?.[0] ?? dead?.toolName ?? recovery.failedUnresolved[0] ?? "an available tool";
  const policyExcerpt = recovery.policyErrors?.[tool];
  const route = recovery.alternativeCandidates[0];
  const unavailable = recovery.broken?.find((b) => b.toolName === tool);
  return {
    tool,
    failedTools: recovery.failedUnresolved,
    repeats: Math.max(recovery.repeats?.[tool] ?? 1, focus?.repeats ?? 1),
    ...(recovery.notExecuted?.includes(tool) === true ? { notExecuted: true as const } : {}),
    ...(recovery.policyBlocked?.includes(tool) === true ? { policy: policyExcerpt !== undefined ? { excerpt: policyExcerpt } : {} } : {}),
    ...(unavailable !== undefined
      ? { unavailable: { streak: unavailable.failureStreak, ...(unavailable.routedVia !== undefined ? { routedVia: unavailable.routedVia } : {}) } }
      : {}),
    ...(recovery.argumentRejected?.includes(tool) === true ? { argumentRejected: true as const } : {}),
    ...(route !== undefined ? { route } : {}),
  };
}

/**
 * Facts about one tool for the same decision, from a writer that names the
 * tool (the RI controller's tool-failure redirect: tool, batch streak,
 * rejected arguments, a named untried route; loop guidance: the looped tool)
 * plus what the step record says about that tool's latest failure (never
 * ran, policy refusal, persistently failing).
 */
export function stepRecoveryFacts(
  steps: readonly ReasoningStep[],
  redirect: { readonly tool: string; readonly streak: number; readonly argumentsRejected?: boolean; readonly route?: string },
): ToolRecoveryFacts {
  let lastError: string | undefined;
  let lastNotExecuted = false;
  for (const step of steps) {
    if (step.type !== "observation" || step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const result = step.metadata?.observationResult;
    if (result?.toolName !== redirect.tool || result.success !== false) continue;
    lastError = result.displayText || step.content || "";
    lastNotExecuted = result.notExecuted === true;
  }
  const unavailable = brokenTools(steps).find((b) => b.toolName === redirect.tool);
  const policyDenied = lastError !== undefined && lastError.length > 0 && isPolicyDeniedToolError(lastError);
  const argumentRejected =
    redirect.argumentsRejected === true || (lastError !== undefined && isArgumentValidationError(lastError));
  return {
    tool: redirect.tool,
    failedTools: [redirect.tool],
    repeats: Math.max(1, redirect.streak),
    ...(lastNotExecuted ? { notExecuted: true as const } : {}),
    ...(policyDenied && lastError !== undefined
      ? { policy: { excerpt: lastError.length > POLICY_ERROR_EXCERPT_CHARS ? `${lastError.slice(0, POLICY_ERROR_EXCERPT_CHARS)}…` : lastError } }
      : {}),
    ...(unavailable !== undefined
      ? { unavailable: { streak: unavailable.failureStreak, ...(unavailable.routedVia !== undefined ? { routedVia: unavailable.routedVia } : {}) } }
      : {}),
    ...(argumentRejected ? { argumentRejected: true as const } : {}),
    ...(redirect.route !== undefined ? { route: redirect.route } : {}),
  };
}

/**
 * Options for the steps-level recovery scan — the subset of KernelInput the
 * scan actually reads. Extracted (F1, 2026-07-02) so the Arbitrator's
 * grounded-terminal gate — which holds an ArbitrationContext, not a full
 * KernelInput — can reuse the SAME failed-unresolved/alternatives logic.
 */
export interface ToolFailureRecoveryOptions {
  readonly requiredTools?: readonly string[];
  readonly requiredToolQuantities?: Readonly<Record<string, number>>;
  readonly relevantTools?: readonly string[];
  readonly availableToolNames?: readonly string[];
  /**
   * The run's tool evidence (`state.evidence`). A tool with a successful call
   * anywhere in the run — a seeded earlier pass included — is not "failed
   * unresolved", even when this pass's `steps` show only its failures.
   */
  readonly evidence: ToolEvidence;
}

/**
 * Identify whether failed tool paths still have viable alternatives.
 *
 * A tool is "failed unresolved" when the run's evidence (`opts.evidence`) holds
 * at least one executed attempt and no success for it (`permanentlyFailed`):
 * run-wide, guard-blocked calls excluded. `steps` supply only the latest error
 * text per tool for the policy-denial classification.
 *
 * Fix B (2026-10-23): each unresolved failure's most-recent error text is
 * classified against {@link isPolicyDeniedToolError}; policy refusals land in
 * `policyBlocked`/`policyErrors` so {@link buildRecoverySteeringGuidance} can
 * steer the model at the denial's own remedy instead of an alternate tool
 * that cannot lift it.
 */
export function getToolFailureRecoveryFromSteps(
  steps: readonly ReasoningStep[],
  opts: ToolFailureRecoveryOptions,
): ToolFailureRecovery {
  const successful = new Set<string>(Object.keys(opts.evidence.successfulCounts));
  /** Most-recent executed-failure text & step index per tool. */
  const lastErrorByTool = new Map<string, string>();
  const lastFailureIndexByTool = new Map<string, number>();
  const lastNotExecutedByTool = new Map<string, boolean>();
  let lastNonMetaSuccessIndex = -1;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    // A guard's refusal is not the tool's error: the call never ran.
    if (step.type !== "observation" || step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const result = step.metadata?.observationResult as
      | { readonly success?: boolean; readonly toolName?: string; readonly displayText?: string }
      | undefined;
    const toolName = result?.toolName;
    if (!toolName) continue;
    if (result.success === true && !RUNNER_META_TOOLS.has(toolName) && !HARNESS_PSEUDO_TOOLS.has(toolName)) {
      lastNonMetaSuccessIndex = i;
    } else if (result.success === false) {
      lastErrorByTool.set(toolName, result.displayText || step.content || "");
      lastFailureIndexByTool.set(toolName, i);
      lastNotExecutedByTool.set(toolName, step.metadata?.observationResult?.notExecuted === true);
    }
  }

  const required = opts.requiredTools ?? [];
  const requiredStillNeeded = effectiveMissingRequired(
    opts.evidence,
    required,
    opts.requiredToolQuantities,
  );
  const relevant = opts.relevantTools ?? [];
  const available = opts.availableToolNames ?? [];

  const candidatePool = [...new Set([...requiredStillNeeded, ...required, ...relevant, ...available])]
    .filter((name) => !RUNNER_META_TOOLS.has(name));

  // Drop stale failures superseded by a later successful non-meta tool call
  // (unless the failed tool is still required or persistently broken as a required tool).
  const requiredStillNeededSetEarly = new Set(requiredStillNeeded);
  const requiredSet = new Set(required);
  const brokenNames = new Set(brokenTools(steps).map((b) => b.toolName));
  const failedUnresolved = opts.evidence.permanentlyFailed.filter((name) => {
    if (RUNNER_META_TOOLS.has(name)) return false;
    if (requiredStillNeededSetEarly.has(name) || (requiredSet.has(name) && brokenNames.has(name))) return true;
    const lastFailIdx = lastFailureIndexByTool.get(name) ?? -1;
    return lastNonMetaSuccessIndex < 0 || lastFailIdx > lastNonMetaSuccessIndex;
  });
  if (failedUnresolved.length === 0) {
    return {
      failedUnresolved: [],
      alternativeCandidates: [],
      policyBlocked: [],
      policyErrors: {},
    };
  }

  const policyBlocked: string[] = [];
  const policyErrors: Record<string, string> = {};
  for (const name of failedUnresolved) {
    const text = lastErrorByTool.get(name) ?? "";
    if (text.length > 0 && isPolicyDeniedToolError(text)) {
      policyBlocked.push(name);
      policyErrors[name] =
        text.length > POLICY_ERROR_EXCERPT_CHARS
          ? `${text.slice(0, POLICY_ERROR_EXCERPT_CHARS)}…`
          : text;
    }
  }

  // Rejected arguments are fixed on the same tool, never by another one.
  const argumentRejected = failedUnresolved.filter((name) =>
    isArgumentValidationError(lastErrorByTool.get(name) ?? ""),
  );
  const argumentRejectedSet = new Set(argumentRejected);
  const substitutable = failedUnresolved.filter((name) => !argumentRejectedSet.has(name));

  const failedUnresolvedSet = new Set(failedUnresolved);
  const requiredStillNeededSet = new Set(requiredStillNeeded);
  // An alternate is named to the model as a substitute for the failed tool, so
  // it must be one (truthfulness audit 2026-11-06, item 2: "file-read failed.
  // Try an alternate path now: file-write"). No substitute → the steer asks
  // for corrected arguments on the failed tool instead.
  const alternativeCandidates = candidatePool.filter((name) => {
    if (failedUnresolvedSet.has(name)) return false;
    if (!substitutable.some((failed) => canSubstitute(failed, name))) return false;
    return requiredStillNeededSet.has(name) || !successful.has(name);
  });

  return {
    failedUnresolved,
    alternativeCandidates,
    policyBlocked,
    policyErrors,
    broken: brokenTools(steps).filter((b) => failedUnresolvedSet.has(b.toolName)),
    argumentRejected,
    notExecuted: failedUnresolved.filter((name) => lastNotExecutedByTool.get(name) === true),
    repeats: Object.fromEntries(
      brokenTools(steps, 1)
        .filter((b) => failedUnresolvedSet.has(b.toolName))
        .map((b) => [b.toolName, b.failureStreak]),
    ),
  };
}

/** Kernel-facing wrapper — preserves the original (state, input) signature. */
export function getToolFailureRecovery(
  state: KernelState,
  input: KernelInput,
): ToolFailureRecovery {
  return getToolFailureRecoveryFromSteps(state.steps, {
    requiredTools: input.requiredTools,
    requiredToolQuantities: input.requiredToolQuantities,
    relevantTools: input.relevantTools,
    availableToolNames: (input.availableToolSchemas ?? []).map((t) => t.name),
    evidence: state.evidence,
  });
}

// ── F3 — repeated-identical-failure detection (2026-07-02) ───────────────────
//
// Bench evidence (cogito:8b rw-8): the model repeated the SAME malformed call
// 4× (`file-write` missing `path`), got 4 identical errors, then gave up and
// shipped a guess. Recovery steering existed but only fired on stall/loop
// guards — several wasted iterations later. This detector lets the runner
// inject the steering at the SECOND identical failure.

/** A trailing streak of identical failures for one tool. */
export interface RepeatedToolFailure {
  readonly toolName: string;
  /** Normalized error class (digits collapsed, lowercased, 80-char prefix). */
  readonly errorClass: string;
  /** Consecutive identical failures in the trailing streak (≥ 2 when returned). */
  readonly streak: number;
  /** Index (in `steps`) of the most recent failure observation in the streak. */
  readonly lastIndex: number;
}

/**
 * Normalize an error string into a comparison class: lowercase, digits
 * collapsed to `#` (timeouts/ports/ids vary run-to-run), 80-char prefix.
 */
export function normalizeToolErrorClass(text: string): string {
  return text.trim().toLowerCase().replace(/\d+/g, "#").slice(0, 80);
}

/**
 * Detect a trailing streak of ≥2 consecutive identical failures (same tool,
 * same normalized error class) among substantive tool observations.
 *
 * "Consecutive" is judged over TOOL observations only — thoughts, actions,
 * harness signals, and metadata-less system observations between failures do
 * not break the streak (they are the normal think→act→observe interleaving).
 * A successful tool observation or a different tool/error DOES break it.
 */
export function detectRepeatedIdenticalToolFailure(
  steps: readonly ReasoningStep[],
): RepeatedToolFailure | null {
  let head: { toolName: string; errorClass: string; index: number } | null = null;
  let streak = 0;

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || step.type !== "observation") continue;
    const result = step.metadata?.observationResult as
      | { readonly success?: boolean; readonly toolName?: string; readonly displayText?: string }
      | undefined;
    const toolName = result?.toolName;
    // Non-tool observations (harness feedback, guard rejections without a real
    // tool result), meta-tools, and harness pseudo-observations (`system`
    // nudges/redirects — success OR failure) are transparent to the streak.
    if (!result || typeof toolName !== "string" || toolName.length === 0) continue;
    if (RUNNER_META_TOOLS.has(toolName) || HARNESS_PSEUDO_TOOLS.has(toolName)) continue;
    if (result.success !== false) break; // a real success ends the streak

    const errorClass = normalizeToolErrorClass(
      result.displayText || step.content || "",
    );
    if (head === null) {
      head = { toolName, errorClass, index: i };
      streak = 1;
      continue;
    }
    if (toolName === head.toolName && errorClass === head.errorClass) {
      streak++;
      continue;
    }
    break; // different tool or different error class
  }

  if (head !== null && streak >= 2) {
    return {
      toolName: head.toolName,
      errorClass: head.errorClass,
      streak,
      lastIndex: head.index,
    };
  }
  return null;
}
