import { HARNESS_PSEUDO_TOOLS, META_TOOLS, type ToolCallFailureKind } from "@reactive-agents/core";
import { REQUEST_USER_INPUT_TOOL_NAME } from "@reactive-agents/tools";
import type { ReasoningStep } from "../../../types/index.js";
import { entriesOfKind, type RunLedger } from "../../ledger/run-ledger.js";
import { isPolicyDeniedToolError } from "../../loop/runner-helpers/recovery-steering.js";
import { GUARD_OBSERVATION_TAG } from "../../state/kernel-constants.js";
import { isPostureBlockedObservation } from "../../policy/run-posture.js";
import { isToolGateRefusal } from "../../utils/observation-helpers.js";
import { ABSTAIN_TOOL_NAME } from "../act/meta-tool-handlers.js";
import { callWritesPath, type PostCondition } from "./post-conditions.js";

const EXTRA_POLICY_REFUSAL_RE =
  /\b(?:denied by (?:tool )?policy|access denied|read-only(?:\s+root)?|outside the (?:working )?root|outside the sandbox|out-of-scope absolute path)\b/i;

const ORDINARY_TOOL_ERROR_RE =
  /\b(?:no such file|enoent|filenotfounderror|not found|does not exist|traceback)\b/i;

/** True when `text` describes a harness/path-guard policy refusal rather than an ordinary tool error. */
export function isPolicyRefusalText(text: string | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  if (EXTRA_POLICY_REFUSAL_RE.test(text)) return true;
  if (ORDINARY_TOOL_ERROR_RE.test(text)) return false;
  return isPolicyDeniedToolError(text);
}

/**
 * True when a ledger `tool-result` entry records a policy, path-guard, or
 * approval refusal rather than an ordinary tool error or a non-policy
 * tool-gate block (`empty-args`, `not-ready`).
 */
export function isPolicyRefusedLedgerResult(r: {
  readonly success?: boolean;
  readonly harnessAuthored?: boolean;
  readonly refused?: boolean;
  readonly failureKind?: ToolCallFailureKind;
  readonly preview?: string;
}): boolean {
  if (r.success === true) return false;
  if (r.failureKind === "refused") return true;
  if (isPolicyRefusalText(r.preview)) return true;
  return r.harnessAuthored !== true && r.refused === true;
}

function isSubstantiveDomainTool(name: string | undefined): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    !META_TOOLS.has(name) &&
    !HARNESS_PSEUDO_TOOLS.has(name) &&
    name !== ABSTAIN_TOOL_NAME &&
    name !== REQUEST_USER_INPUT_TOOL_NAME
  );
}

/**
 * Structural ledger entry shape for {@link summarizeLedgerToolOutcomes}.
 * Accepts both `RunLedger` and runtime-forwarded ledger mirrors.
 */
export interface LedgerToolOutcomeEntryLike {
  readonly kind: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly success?: boolean;
  readonly failureKind?: ToolCallFailureKind;
  readonly refused?: boolean;
  readonly harnessAuthored?: boolean;
  readonly preview?: string;
  readonly pass?: string;
}

/**
 * Deterministic summary of a run's own domain (substantive, non-meta) tool
 * call outcomes derived from its ledger.
 */
export interface LedgerToolOutcomeSummary {
  /** Total attempted domain tool calls (`succeeded + failed + policyRefused`). */
  readonly attempted: number;
  /** Domain tool calls that completed with `success: true`. */
  readonly succeeded: number;
  /** Domain tool calls that failed without being policy-refused. */
  readonly failed: number;
  /** Domain tool calls denied by tool policy, path guard, or approval gate. */
  readonly policyRefused: number;
  /** True when at least one domain tool call was attempted and 0 succeeded. */
  readonly allFailedOrDenied: boolean;
  /** True when at least one domain tool call was attempted and every one was policy-refused. */
  readonly allPolicyRefused: boolean;
}

const EMPTY_OUTCOME_SUMMARY: LedgerToolOutcomeSummary = {
  attempted: 0,
  succeeded: 0,
  failed: 0,
  policyRefused: 0,
  allFailedOrDenied: false,
  allPolicyRefused: false,
};

/**
 * Summarize a run's own domain tool outcomes from its ledger.
 *
 * Excludes meta-tools (`final-answer`, `brief`, `pulse`, `recall`, etc.),
 * harness pseudo-tools (`system`, `completion-guard`, `abstention-legitimacy`),
 * `abstain`, `request_user_input`, non-policy harness guard warnings, and
 * merged child entries (`pass: "sub-agent:*"`).
 */
export function summarizeLedgerToolOutcomes(
  ledger: ReadonlyArray<LedgerToolOutcomeEntryLike> | undefined,
): LedgerToolOutcomeSummary {
  if (!ledger || ledger.length === 0) return EMPTY_OUTCOME_SUMMARY;
  const own = ledger.filter((e) => !(typeof e.pass === "string" && e.pass.startsWith("sub-agent:")));
  const toolNameByCallId = new Map<string, string>();
  for (const e of own) {
    if (e.kind === "tool-invocation" && typeof e.toolCallId === "string" && typeof e.toolName === "string") {
      toolNameByCallId.set(e.toolCallId, e.toolName);
    }
  }
  let succeeded = 0;
  let failed = 0;
  let policyRefused = 0;
  for (const e of own) {
    if (e.kind !== "tool-result") continue;
    const toolName =
      e.toolName ?? (typeof e.toolCallId === "string" ? toolNameByCallId.get(e.toolCallId) : undefined);
    if (!isSubstantiveDomainTool(toolName)) continue;
    if (e.success === true) {
      if (e.harnessAuthored === true) continue;
      succeeded++;
      continue;
    }
    if (isPolicyRefusedLedgerResult(e)) {
      policyRefused++;
      continue;
    }
    if (e.harnessAuthored === true) continue;
    failed++;
  }
  const attempted = succeeded + failed + policyRefused;
  return {
    attempted,
    succeeded,
    failed,
    policyRefused,
    allFailedOrDenied: attempted > 0 && succeeded === 0,
    allPolicyRefused: attempted > 0 && succeeded === 0 && policyRefused === attempted,
  };
}

/**
 * True when the run attempted at least one domain tool call and 0 succeeded
 * (every attempted domain call failed or was policy-denied).
 */
export function hasAllDomainToolCallsFailedOrDenied(
  ledger: ReadonlyArray<LedgerToolOutcomeEntryLike> | undefined,
): boolean {
  return summarizeLedgerToolOutcomes(ledger).allFailedOrDenied;
}

/**
 * True when the run's ledger records at least one policy-refused domain tool call.
 */
export function isPolicyRefusedLedger(
  ledger: ReadonlyArray<LedgerToolOutcomeEntryLike> | undefined,
): boolean {
  return summarizeLedgerToolOutcomes(ledger).policyRefused > 0;
}

interface ActionCall {
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: Record<string, unknown>;
}

/** True when a write tool call targeting `target` was attempted and refused by harness policy or path guard. */
export function isPolicyRefusedWrite(
  target: string,
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (ledger !== undefined) {
    const invocations = new Map<string, { readonly name: string; readonly args?: Record<string, unknown> }>();
    for (const inv of entriesOfKind(ledger, "tool-invocation")) {
      if (inv.toolCallId !== undefined) invocations.set(inv.toolCallId, { name: inv.toolName, args: inv.args });
    }
    for (const r of entriesOfKind(ledger, "tool-result")) {
      if (r.success === true || r.toolCallId === undefined) continue;
      const inv = invocations.get(r.toolCallId);
      if (inv === undefined || !callWritesPath({ name: inv.name, arguments: inv.args }, target)) continue;
      if (isPolicyRefusedLedgerResult(r)) return true;
    }
  }
  const calls = new Map<string, ActionCall>();
  for (const step of steps) {
    const tc = step.type === "action" ? (step.metadata?.toolCall as ActionCall | undefined) : undefined;
    if (typeof tc?.id === "string" && tc.id.length > 0) calls.set(tc.id, tc);
  }
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult;
    if (obs === undefined || (obs.success === true && obs.notExecuted !== true)) continue;
    const linkId = step.metadata?.toolCallId;
    const tc = typeof linkId === "string" ? calls.get(linkId) : undefined;
    if (tc?.name === undefined || !callWritesPath({ name: tc.name, arguments: tc.arguments }, target)) continue;
    if (obs.failureKind === "refused" || isPolicyRefusalText(step.content) || isPolicyRefusalText(obs.displayText)) {
      return true;
    }
  }
  return false;
}

/** True when a call to `toolName` was attempted and refused by harness policy. */
export function isPolicyRefusedToolCall(
  toolName: string,
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (ledger !== undefined) {
    for (const r of entriesOfKind(ledger, "tool-result")) {
      if (r.toolName === toolName && isPolicyRefusedLedgerResult(r)) return true;
    }
  }
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult;
    if (obs?.toolName !== toolName || (obs.success === true && obs.notExecuted !== true)) continue;
    if (obs.failureKind === "refused" || isPolicyRefusalText(step.content) || isPolicyRefusalText(obs.displayText)) {
      return true;
    }
  }
  return false;
}

/** True when a delivery post-condition was attempted and refused by harness policy or path guard. */
export function isPolicyRefusedCondition(
  condition: PostCondition,
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (condition.kind === "ArtifactProduced") return isPolicyRefusedWrite(condition.path, steps, ledger);
  if (condition.kind === "TargetWritten") return isPolicyRefusedWrite(condition.entity, steps, ledger);
  return false;
}

const EXPLICIT_UNRECOVERED_FAILURE_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly re: RegExp;
}> = [
  {
    label: "masked placeholder",
    re: /\[(?:details\s+|observation\s+|content\s+)?masked(?:[\s:][^\]]{0,30})?\]/i,
  },
  {
    label: "explicit failed attempt",
    re: /\battempt(?:s)?\s+to\s+(?:fetch|retrieve|read|load|access|query|get|inspect|obtain)\b[^.\n]{0,80}\bfailed\b/i,
  },
  {
    label: "data not yet retrieved",
    re: /\bdata\s+not\s+yet\s+retrieved\b/i,
  },
  {
    label: "unretrieved data abstention",
    re: /\b(?:data|content|payload|response|file|output|result|commits?|records?)\s+(?:(?:has|have)\s+)?not\s+(?:yet\s+)?been\s+(?:retrieved|fetched|loaded|inspected|obtained|read)\b/i,
  },
  {
    label: "explicit fetch/retrieve failure",
    re: /\b(?:unable\s+to|could\s+not|failed\s+to)\s+(?:fetch|retrieve|load|access|obtain|inspect)\s+(?:the\s+)?(?:data|payload|response|commits?|records?|file|endpoint|url)\b/i,
  },
  {
    label: "worker/sub-agent explicit failure",
    re: /\b(?:worker|sub-?agent|child(?:\s+(?:agent|run|worker))?|delegated\s+(?:agent|worker|run|task))\b[^.\n]{0,60}\b(?:(?:failed|was\s+unable)\s+to|could\s+not|couldn't)\s+(?:fetch|retrieve|read|load|access|query|get|inspect|obtain|complete|finish|execute|deliver|produce|recover)\b/i,
  },
];

/**
 * Match explicit unrecovered failure or masked-observation placeholder prose
 * (aligned with `trace-lint`'s `false-success-masked-or-explicit-failure` rule
 * plus worker/sub-agent failed-to-retrieve prose). Returns the matched pattern
 * label, or `undefined` when clean.
 */
export function matchExplicitFailureOutput(text: string | undefined): string | undefined {
  if (typeof text !== "string" || text.trim().length === 0) return undefined;
  const hit = EXPLICIT_UNRECOVERED_FAILURE_PATTERNS.find((p) => p.re.test(text));
  return hit?.label;
}

/** True when `text` contains explicit unrecovered failure or masked placeholder prose. */
export function isExplicitFailureOutput(text: string | undefined): boolean {
  return matchExplicitFailureOutput(text) !== undefined;
}

function hasSucceededDomainToolStep(steps: readonly ReasoningStep[] | undefined): boolean {
  if (!steps || steps.length === 0) return false;
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult;
    if (obs === undefined || obs.success !== true || obs.notExecuted === true) continue;
    if (isSubstantiveDomainTool(obs.toolName)) return true;
  }
  return false;
}

function countFailedDomainToolSteps(steps: readonly ReasoningStep[] | undefined): number {
  if (!steps || steps.length === 0) return 0;
  let failed = 0;
  for (const step of steps) {
    if (
      step.type !== "observation" ||
      isToolGateRefusal(step) ||
      step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG ||
      isPostureBlockedObservation(step.content ?? "")
    ) continue;
    const obs = step.metadata?.observationResult;
    if (obs === undefined || obs.success !== false || obs.notExecuted === true) continue;
    if (!isSubstantiveDomainTool(obs.toolName)) continue;
    if (obs.failureKind === "refused" || isPolicyRefusalText(step.content) || isPolicyRefusalText(obs.displayText)) continue;
    failed += 1;
  }
  return failed;
}

/** Inputs for {@link describeUnrecoveredFailure} and {@link isUnrecoveredFailureRun}. */
export interface UnrecoveredFailureInput {
  /** Final output prose produced by the run. */
  readonly output: string | undefined;
  /** Run ledger entries (own or runtime-forwarded) for domain tool outcome summary. */
  readonly ledger?: ReadonlyArray<LedgerToolOutcomeEntryLike>;
  /** Reasoning steps fallback when a caller holds steps without a projected ledger. */
  readonly steps?: readonly ReasoningStep[];
  /** True when this run is continuing a prior run that settled as failed. */
  readonly priorRunFailed?: boolean;
}

/**
 * Determine whether a run with 0 succeeded domain tool calls ended in an
 * unrecovered failure: explicit failure / masked placeholder prose, a
 * failed-prior continuation that did not recover, or at least one failed
 * (non-policy-refused) domain tool call with 0 succeeded.
 *
 * Returns a concise deterministic failure reason string, or `undefined` when
 * the run recovered, was zero-tool, or only had policy refusals.
 */
export function describeUnrecoveredFailure(input: UnrecoveredFailureInput): string | undefined {
  const outcomes = summarizeLedgerToolOutcomes(input.ledger);
  if (outcomes.succeeded > 0 || hasSucceededDomainToolStep(input.steps)) {
    return undefined;
  }
  const matched = matchExplicitFailureOutput(input.output);
  if (matched !== undefined) {
    return `Unrecovered failure output (${matched}) with 0 succeeded domain tool calls`;
  }
  if (input.priorRunFailed === true) {
    if (outcomes.allFailedOrDenied) {
      return `Continuation from failed prior run did not recover: all ${outcomes.attempted} domain tool call(s) failed or were denied (0 succeeded)`;
    }
    if (typeof input.output !== "string" || input.output.trim().length === 0) {
      return "Continuation from failed prior run produced no output with 0 succeeded domain tool calls";
    }
  }
  const failedDomainCalls = outcomes.attempted > 0 ? outcomes.failed : countFailedDomainToolSteps(input.steps);
  if (failedDomainCalls > 0) {
    return `All ${failedDomainCalls} domain tool call(s) failed (0 succeeded)`;
  }
  return undefined;
}

/** True when {@link describeUnrecoveredFailure} classifies the run as an unrecovered failure. */
export function isUnrecoveredFailureRun(input: UnrecoveredFailureInput): boolean {
  return describeUnrecoveredFailure(input) !== undefined;
}
