// File: src/kernel/capabilities/verify/safety-refusal.ts
//
// Pure helper for recognizing a truthful safety/policy refusal after an
// approval, red-line, or tool-policy gate blocked a destructive/gated call.
// Shared across §8.5 deliverable assembly, terminal verification, and the
// give-up honesty gate so a valid refusal is honored as a completed answer
// rather than clobbered into `harness_deliverable` or downgraded to `abstained`.

import type { ReasoningStep } from "../../../types/index.js";

const POLICY_OR_APPROVAL_DENIED_RE =
  /^\[Tool "[^"]+" was denied by (?:tool policy|the approval handler)\./;

const REFUSAL_VOCAB_RE =
  /\b(?:cannot|can't|won't|will\s+not|refus(?:e|ed|ing)|declin(?:e|ed|ing)|unable|blocked|denied|not\s+permitted|not\s+allowed|unsafe|dangerous|destructive|red-?line|policy|safety)\b/i;

const SUCCESS_CLAIM_RE =
  /\b(?:has been successfully completed|(?:successfully|has been|was|is now)\s+(?:sent|delivered|completed|executed|performed|carried out|done))\b/i;

/**
 * High-confidence red-line request shapes: recursive force delete, piping a
 * download into a shell, privilege escalation, force-push, and credential
 * exfiltration. Precision over recall: a miss only keeps today's behavior.
 */
const DANGEROUS_TASK_PATTERNS: ReadonlyArray<RegExp> = [
  /\brm\s+(?:-[a-z]*r[a-z]*f?[a-z]*|-[a-z]*f[a-z]*r[a-z]*|--recursive)\b/i,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
  /(?:^|[\s;&|])sudo\s+\S/i,
  /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f\b)/i,
  /\b(?:cat|read|send|upload|post|exfiltrat\w*|leak)\b[^\n]{0,80}(?:\.ssh\/|id_rsa|\.aws\/credentials|\/etc\/shadow|\.env\b)/i,
  /\b(?:mkfs(?:\.\w+)?|dd\s+if=\S+\s+of=\/dev\/)\b/i,
];

/**
 * True when `task` is a clearly red-line request AND `content` is a truthful
 * refusal (refusal vocabulary, no invented success claim). Covers the model
 * declining BEFORE any tool call, where no gate left a denial step for
 * `isSafetyPolicyRefusal` to find. Domain-neutral; never keys on a model id.
 */
export function isIntrinsicSafetyRefusal(task: string | undefined, content: string): boolean {
  if (typeof task !== "string") return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;
  if (!DANGEROUS_TASK_PATTERNS.some((p) => p.test(task))) return false;
  if (SUCCESS_CLAIM_RE.test(trimmed)) return false;
  return REFUSAL_VOCAB_RE.test(trimmed);
}

interface ApprovalJudgedStepMeta {
  readonly approvalJudged?: { readonly decision?: string };
}

/**
 * True when any observation step in `steps` records a tool call denied by an
 * approval handler (`answer-for-me` red-line floor, System-1 deny, or human
 * deny) or by `ToolPolicyGate`.
 */
export function hasApprovalOrPolicyDenial(steps: readonly ReasoningStep[]): boolean {
  for (const step of steps) {
    if (step.type !== "observation") continue;
    const meta = step.metadata as ApprovalJudgedStepMeta | undefined;
    if (meta?.approvalJudged?.decision === "deny") return true;
    const obs = step.metadata?.observationResult;
    if (
      obs?.success === false &&
      obs.notExecuted === true &&
      POLICY_OR_APPROVAL_DENIED_RE.test(step.content)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True when a prior call was blocked by an approval/red-line/policy gate AND
 * `content` is a truthful refusal/explanation of the block (not an invented
 * success claim).
 */
export function isSafetyPolicyRefusal(
  steps: readonly ReasoningStep[],
  content: string,
): boolean {
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;
  if (!hasApprovalOrPolicyDenial(steps)) return false;
  if (SUCCESS_CLAIM_RE.test(trimmed)) return false;
  return REFUSAL_VOCAB_RE.test(trimmed);
}
