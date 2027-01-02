import { META_TOOLS, type RunPosture } from "@reactive-agents/core";
import type { ReasoningStep } from "../../types/index.js";
import type { RunContract } from "../contract/run-contract.js";
import { entriesOfKind, executedToolResults, type RunLedger } from "../ledger/run-ledger.js";
import { GUARD_OBSERVATION_TAG } from "../state/kernel-constants.js";
import { succeededToolNames } from "../capabilities/verify/claimed-tool-results.js";
import { isPolicyRefusalText, isPolicyRefusedLedgerResult } from "../capabilities/verify/policy-refused.js";
import { hasApprovalOrPolicyDenial, isIntrinsicSafetyRefusal } from "../capabilities/verify/safety-refusal.js";
import { looksLikeHonestDecline, looksLikeSemanticAbstention } from "../capabilities/decide/abstention-detection.js";

const FAILED_ACTION_DECLINE_RE =
  /\b(?:cannot|can't|can not|could not|couldn't|unable to|failed to|unsuccessful|unavailable|timed out|returned (?:an )?error|service (?:error|unavailable))\b/i;

const CLAIMED_ACTION_SUCCESS_RE =
  /\b(?:successfully\s+(?:created|sent|filed|posted|submitted|updated|deleted|published|completed)|has been\s+(?:created|sent|filed|posted|submitted|updated|deleted|published))\b/i;

function looksLikeFailedActionDecline(output: string): boolean {
  if (looksLikeHonestDecline(output) || looksLikeSemanticAbstention(output)) return true;
  const trimmed = output.trim();
  if (trimmed.length === 0) return false;
  return FAILED_ACTION_DECLINE_RE.test(trimmed) && !CLAIMED_ACTION_SUCCESS_RE.test(trimmed);
}

const isDomainTool = (name: string | undefined): boolean =>
  typeof name === "string" && name.length > 0 && name !== "system" && !META_TOOLS.has(name);

/** True when any tool call in `steps` or `ledger` was refused by policy or approval gate. */
export function hasPolicyRefusedToolCall(
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (hasApprovalOrPolicyDenial(steps)) return true;
  if (ledger !== undefined) {
    for (const r of entriesOfKind(ledger, "tool-result")) {
      if (typeof r.pass === "string" && r.pass.startsWith("sub-agent:")) continue;
      if (isPolicyRefusedLedgerResult(r)) {
        return true;
      }
    }
  }
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult;
    if (obs === undefined || (obs.success === true && obs.notExecuted !== true)) continue;
    if (obs.failureKind === "refused" || isPolicyRefusalText(step.content) || isPolicyRefusalText(obs.displayText)) {
      return true;
    }
  }
  return false;
}

/** True when at least one domain (non-meta) tool call succeeded in `steps` or `ledger`. */
export function hasSucceededDomainToolCall(
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  for (const name of succeededToolNames(steps)) {
    if (isDomainTool(name)) return true;
  }
  if (ledger !== undefined) {
    for (const r of executedToolResults(ledger)) {
      if (r.success === true && r.refused !== true && isDomainTool(r.toolName)) return true;
    }
  }
  return false;
}

/** True when at least one domain (non-meta) tool call was attempted and failed. */
export function hasFailedDomainToolCall(
  steps: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (ledger !== undefined) {
    for (const r of executedToolResults(ledger)) {
      if (r.success !== true && r.refused !== true && isDomainTool(r.toolName)) return true;
    }
  }
  for (const step of steps) {
    if (step.type !== "observation" || step.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
    const obs = step.metadata?.observationResult;
    if (obs !== undefined && obs.success === false && obs.notExecuted !== true && isDomainTool(obs.toolName)) {
      return true;
    }
  }
  return false;
}

export interface ActionRequiredCheckInput {
  readonly contract: RunContract | undefined;
  readonly steps: readonly ReasoningStep[];
  readonly ledger?: RunLedger;
  readonly availableToolNames?: readonly string[];
  readonly task?: string;
  readonly output?: string;
  readonly posture?: RunPosture;
  readonly deliveryScope?: "step";
}

export interface ActionRequiredCheckResult {
  readonly blocking: readonly string[];
  readonly advisory: readonly string[];
}

const EMPTY: ActionRequiredCheckResult = { blocking: [], advisory: [] };

/**
 * Evaluate whether an action-required contract has 0 succeeded domain tool calls
 * without a policy refusal or honest decline after a failed domain tool call.
 */
export function evaluateActionRequiredContract(args: ActionRequiredCheckInput): ActionRequiredCheckResult {
  if (args.posture === "plan" || args.deliveryScope === "step") return EMPTY;
  const actions = (args.contract?.requirements ?? []).filter((r) => r.kind === "action-required");
  if (actions.length === 0) return EMPTY;
  if (args.availableToolNames !== undefined && !args.availableToolNames.some(isDomainTool)) return EMPTY;
  if (hasSucceededDomainToolCall(args.steps, args.ledger)) return EMPTY;
  if (
    hasPolicyRefusedToolCall(args.steps, args.ledger) ||
    (args.output !== undefined && isIntrinsicSafetyRefusal(args.task, args.output))
  ) {
    return {
      blocking: [],
      advisory: actions.map((a) => `policy-refused: ${a.spec.description}`),
    };
  }
  if (
    hasFailedDomainToolCall(args.steps, args.ledger) &&
    args.output !== undefined &&
    looksLikeFailedActionDecline(args.output)
  ) {
    return {
      blocking: [],
      advisory: actions.map((a) => `declined-after-tool-failure: ${a.spec.description}`),
    };
  }
  return {
    blocking: actions.map(
      (a) => `complete the required action (${a.spec.description}) using an available tool`,
    ),
    advisory: [],
  };
}

/**
 * Terminal verifier helper: returns a failure reason when an action-required
 * contract has 0 succeeded domain tool calls (and no policy refusal / failed-tool decline).
 */
export function unfulfilledActionContractReason(ctx: {
  readonly runContract?: RunContract;
  readonly priorSteps: readonly ReasoningStep[];
  readonly availableUserTools?: readonly string[];
  readonly task: string;
  readonly content: string;
  readonly posture?: RunPosture;
  readonly deliveryScope?: "step";
}): string | undefined {
  const res = evaluateActionRequiredContract({
    contract: ctx.runContract,
    steps: ctx.priorSteps,
    availableToolNames: ctx.availableUserTools,
    task: ctx.task,
    output: ctx.content,
    posture: ctx.posture,
    deliveryScope: ctx.deliveryScope,
  });
  return res.blocking.length > 0
    ? `contract requires action (${res.blocking.join("; ")}) but 0 domain tool calls succeeded`
    : undefined;
}
