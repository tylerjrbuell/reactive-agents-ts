/**
 * governance/approval-verdict.ts — pure combiner for the approval gate decision.
 *
 * `ToolPolicyGate` is the single decision authority. Tool-definition
 * `requiresApproval` and shell `approvalCommands` are INPUTS that can only
 * escalate to approval; a policy `allow` never lifts them (matches
 * `ToolService.execute`: needsApproval = definition flag || policy escalation).
 */
import type { ToolEffect } from "../read-only.js";
import type { ToolPolicyDecision } from "./tool-policy-gate.js";

/** Inputs to {@link combineApprovalVerdict}. */
export interface ApprovalVerdictInput {
  /** True when the tool definition or shell `approvalCommands` demand approval. */
  readonly inputsRequireApproval: boolean;
  /** Budget-neutral policy decision (from `inspectToolPolicyGate`), if a gate exists. */
  readonly policy?: ToolPolicyDecision;
}

/** Combined approval gate verdict. */
export interface ApprovalVerdict {
  readonly action: "allow" | "deny" | "require-approval";
  /** Which input decided: the policy gate, tool-definition inputs, or neither. */
  readonly source: "policy-gate" | "tool-inputs" | "none";
  /** Call effect echoed from the policy decision when present. */
  readonly effect?: ToolEffect;
  readonly kind?: "policy-denied" | "budget-exceeded";
  readonly reason?: string;
}

/**
 * Combine the policy gate decision with tool-input approval demands.
 * Precedence: policy deny > policy require-approval > inputs require-approval > allow.
 *
 * @param input - Inputs flag and optional policy decision
 * @returns The combined {@link ApprovalVerdict}
 */
export function combineApprovalVerdict(input: ApprovalVerdictInput): ApprovalVerdict {
  const { policy, inputsRequireApproval } = input;
  const echo = {
    ...(policy?.effect !== undefined ? { effect: policy.effect } : {}),
    ...(policy?.kind !== undefined ? { kind: policy.kind } : {}),
    ...(policy?.reason !== undefined ? { reason: policy.reason } : {}),
  };
  if (policy?.decision === "deny") {
    return { action: "deny", source: "policy-gate", ...echo };
  }
  if (policy?.decision === "require-approval") {
    return { action: "require-approval", source: "policy-gate", ...echo };
  }
  if (inputsRequireApproval) {
    return {
      action: "require-approval",
      source: "tool-inputs",
      ...(policy?.effect !== undefined ? { effect: policy.effect } : {}),
    };
  }
  return {
    action: "allow",
    source: policy !== undefined ? "policy-gate" : "none",
    ...(policy?.effect !== undefined ? { effect: policy.effect } : {}),
  };
}
