/**
 * governance/approval-verdict.ts — pure combiner for the approval gate decision.
 *
 * `ToolPolicyGate` is the single decision authority. Two kinds of input can
 * escalate to approval:
 *   - `inputsRequireApproval` — explicit caller gates (shell `approvalCommands`,
 *     per-call demands). A policy `allow` NEVER lifts these.
 *   - `definitionRequiresApproval` — the static `ToolDefinition.requiresApproval`
 *     flag. An EXPLICIT policy allow (exact, glob or effect rule matched;
 *     `policy.explicit === true`) lifts it; a bare `defaultAction` allow does not.
 * Matches `ToolService.execute`.
 */
import type {
  PauseReasonKind,
  TrustGrant,
  TrustGrantId,
  TrustScope,
} from "@reactive-agents/core";
import type { ToolEffect } from "../read-only.js";
import type { ToolPolicyDecision } from "./tool-policy-gate.js";

/** Inputs to {@link combineApprovalVerdict}. */
export interface ApprovalVerdictInput {
  /** True when explicit caller gates (e.g. shell `approvalCommands`) demand approval. Never lifted. */
  readonly inputsRequireApproval: boolean;
  /**
   * Static `ToolDefinition.requiresApproval`. Lifted by an explicit policy allow.
   * Omitted = false (behavior identical to before this field existed).
   */
  readonly definitionRequiresApproval?: boolean;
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
  /** Structured pause reason echoed from `ToolPolicyDecision`. */
  readonly pauseReasonKind?: PauseReasonKind;
  /** Matched TrustGrant id echoed from `ToolPolicyDecision`. */
  readonly matchedGrantId?: TrustGrantId;
  /** Matched TrustGrant scope echoed from `ToolPolicyDecision`. */
  readonly matchedGrantScope?: TrustScope;
  /** Matched TrustGrant canonical target echoed from `ToolPolicyDecision`. */
  readonly matchedGrantTarget?: string;
  /** Expired or exhausted TrustGrant echoed when `pauseReasonKind === "grant-expired"`. */
  readonly expiredGrant?: TrustGrant;
  /** True when the non-overridable Safe Floor triggered. */
  readonly safeFloor?: boolean;
}

/**
 * Combine the policy gate decision with tool-input approval demands.
 * Precedence: policy deny > policy require-approval > inputs require-approval >
 * (definition requires approval, unless lifted by an explicit policy allow) > allow.
 *
 * @param input - Inputs flag and optional policy decision
 * @returns The combined {@link ApprovalVerdict}
 */
export function combineApprovalVerdict(input: ApprovalVerdictInput): ApprovalVerdict {
  const { policy, inputsRequireApproval } = input;
  const grantEcho = {
    ...(policy?.pauseReasonKind !== undefined ? { pauseReasonKind: policy.pauseReasonKind } : {}),
    ...(policy?.matchedGrantId !== undefined ? { matchedGrantId: policy.matchedGrantId } : {}),
    ...(policy?.matchedGrantScope !== undefined ? { matchedGrantScope: policy.matchedGrantScope } : {}),
    ...(policy?.matchedGrantTarget !== undefined ? { matchedGrantTarget: policy.matchedGrantTarget } : {}),
    ...(policy?.expiredGrant !== undefined ? { expiredGrant: policy.expiredGrant } : {}),
    ...(policy?.safeFloor === true ? { safeFloor: true } : {}),
  };
  const echo = {
    ...(policy?.effect !== undefined ? { effect: policy.effect } : {}),
    ...(policy?.kind !== undefined ? { kind: policy.kind } : {}),
    ...(policy?.reason !== undefined ? { reason: policy.reason } : {}),
    ...grantEcho,
  };
  if (policy?.decision === "deny") {
    return { action: "deny", source: "policy-gate", ...echo };
  }
  if (policy?.decision === "require-approval") {
    return { action: "require-approval", source: "policy-gate", ...echo };
  }
  const definitionLifted = policy?.decision === "allow" && policy.explicit === true;
  if (inputsRequireApproval || (input.definitionRequiresApproval === true && !definitionLifted)) {
    return {
      action: "require-approval",
      source: "tool-inputs",
      ...(policy?.effect !== undefined ? { effect: policy.effect } : {}),
      ...grantEcho,
    };
  }
  return {
    action: "allow",
    source: policy !== undefined ? "policy-gate" : "none",
    ...(policy?.effect !== undefined ? { effect: policy.effect } : {}),
    ...grantEcho,
  };
}
