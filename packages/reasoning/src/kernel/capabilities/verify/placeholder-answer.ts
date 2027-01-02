import type { ReasoningStep } from "../../../types/index.js";

const PLACEHOLDER_MASK_RE = /\[(?:Details\s+)?Masked\]/i;
const EXPLICIT_FETCH_FAILURE_RE =
  /\battempt(?:s)?\s+to\s+(?:fetch|retrieve|read|get|query|load)\b[^.!?\n]{0,80}\bfailed\b/i;
const UNRETRIEVED_DATA_RE =
  /\bdata\s+(?:has\s+)?not\s+(?:yet\s+)?been\s+retrieved\b|\bdata\s+not\s+yet\s+retrieved\b/i;

/**
 * Reject terminal outputs that contain masking placeholders (`[Masked]`,
 * `[Details masked]`) or explicit-failure / unretrieved-data abstentions
 * (`"attempt to fetch ... failed"`, `"data not yet retrieved"`) without a
 * subsequent successful retrieval observation.
 */
export function placeholderOrFailureAbstentionCheck(
  content: string,
  priorSteps: readonly ReasoningStep[],
  terminatedBy: string | undefined,
  safetyRefusal: boolean,
):
  | {
      readonly name: "output-not-placeholder-or-failure";
      readonly passed: false;
      readonly severity: "reject";
      readonly reason: string;
    }
  | undefined {
  if (terminatedBy === "abstained" || safetyRefusal) return undefined;
  if (PLACEHOLDER_MASK_RE.test(content)) {
    return {
      name: "output-not-placeholder-or-failure",
      passed: false,
      severity: "reject",
      reason: "output contains placeholder/masking token ([Masked]) instead of grounded values",
    };
  }
  const hasExplicitFailure = EXPLICIT_FETCH_FAILURE_RE.test(content);
  const hasUnretrievedData = UNRETRIEVED_DATA_RE.test(content);
  if (!hasExplicitFailure && !hasUnretrievedData) return undefined;

  let lastFailIdx = -1;
  let lastOkIdx = -1;
  for (let i = 0; i < priorSteps.length; i++) {
    const step = priorSteps[i]!;
    if (step.type !== "observation") continue;
    const obs = step.metadata?.observationResult as { success?: boolean } | undefined;
    if (obs?.success === false) lastFailIdx = i;
    else if (obs?.success === true) lastOkIdx = i;
  }
  if (lastOkIdx > lastFailIdx && lastFailIdx >= 0 && !hasUnretrievedData) return undefined;
  return {
    name: "output-not-placeholder-or-failure",
    passed: false,
    severity: "reject",
    reason: hasUnretrievedData
      ? "output states data was not yet retrieved"
      : "output reports an unresolved fetch/retrieval failure",
  };
}
