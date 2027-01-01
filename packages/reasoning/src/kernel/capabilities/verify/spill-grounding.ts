import type { ReasoningStep } from "../../../types/index.js";

const SPILL_HANDLE_RE = /\b(_tool_result_\d+|res_[0-9a-f]{8,})\b/;
const TRUNCATED_PREVIEW_MARKER_RE =
  /truncated preview|compressed preview|preview only|chars elided|\[STORED:/i;
const RAX_OBS_PATH_RE = /\.rax\/runs\/[^\s\])"';,]+\/obs\/[^\s\])"';,]+/;
const SPILLED_TO_DISK_RE = /\[SPILLED_TO_DISK:([^\]]+)\]/;
const INSPECTION_TOOL_RE = /(?:^|\/)(?:recall|file-read|shell-execute)$/;
const ACTION_CONTENT_TOOL_RE = /^\s*(?:ACTION:\s*)?(recall|file-read|shell-execute)\b/i;
const COMPLETE_PREVIEW_MARKER_RE = /complete preview|✓ Preview is complete|All \d+ items:/i;
const PLACEHOLDER_MASK_RE = /\[(?:Details\s+)?Masked\]/i;
const EXPLICIT_FETCH_FAILURE_RE =
  /\battempt(?:s)?\s+to\s+(?:fetch|retrieve|read|get|query|load)\b[^.!?\n]{0,80}\bfailed\b/i;
const UNRETRIEVED_DATA_RE =
  /\bdata\s+(?:has\s+)?not\s+(?:yet\s+)?been\s+retrieved\b|\bdata\s+not\s+yet\s+retrieved\b/i;

interface SpilledObservation {
  readonly index: number;
  readonly refs: readonly string[];
}

function extractToolName(step: ReasoningStep): string | undefined {
  const tc = step.metadata?.toolCall as { readonly name?: unknown } | undefined;
  if (typeof tc?.name === "string" && tc.name.length > 0) return tc.name;
  const obs = step.metadata?.observationResult as { readonly toolName?: unknown } | undefined;
  if (typeof obs?.toolName === "string" && obs.toolName.length > 0) return obs.toolName;
  if (typeof step.metadata?.toolUsed === "string" && step.metadata.toolUsed.length > 0) {
    return step.metadata.toolUsed;
  }
  if (step.type === "action") {
    const m = ACTION_CONTENT_TOOL_RE.exec(step.content);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return undefined;
}

function detectSpilledObservation(step: ReasoningStep, index: number): SpilledObservation | undefined {
  if (step.type !== "observation") return undefined;
  const toolName = extractToolName(step);
  if (toolName === "recall") return undefined;

  const meta = step.metadata;
  const storedKey =
    typeof meta?.storedKey === "string" && meta.storedKey.length > 0 ? meta.storedKey : undefined;
  const resultTruncated =
    (meta as Readonly<Record<string, unknown>> | undefined)?.resultTruncated === true;
  const content = step.content ?? "";

  if (
    !resultTruncated &&
    COMPLETE_PREVIEW_MARKER_RE.test(content) &&
    !TRUNCATED_PREVIEW_MARKER_RE.test(content) &&
    !SPILLED_TO_DISK_RE.test(content)
  ) {
    return undefined;
  }

  const diskMatch = SPILLED_TO_DISK_RE.exec(content);
  const obsPathMatch = RAX_OBS_PATH_RE.exec(content);
  const spilledPath = diskMatch?.[1]?.trim() || obsPathMatch?.[0];

  const handleMatch =
    TRUNCATED_PREVIEW_MARKER_RE.test(content) ? SPILL_HANDLE_RE.exec(content)?.[1] : undefined;

  if (storedKey === undefined && !resultTruncated && spilledPath === undefined && handleMatch === undefined) {
    return undefined;
  }

  const refs: string[] = [];
  if (storedKey !== undefined) refs.push(storedKey);
  if (spilledPath !== undefined && !refs.includes(spilledPath)) refs.push(spilledPath);
  if (handleMatch !== undefined && !refs.includes(handleMatch)) refs.push(handleMatch);
  return { index, refs };
}

function stepInspectsSpill(step: ReasoningStep, spill: SpilledObservation): boolean {
  if (step.type !== "action" && step.type !== "observation") return false;
  const toolName = extractToolName(step);
  if (toolName === undefined || !INSPECTION_TOOL_RE.test(toolName)) return false;

  const tc = step.metadata?.toolCall as { readonly arguments?: unknown } | undefined;
  const argsObj =
    typeof tc?.arguments === "object" && tc.arguments !== null && !Array.isArray(tc.arguments)
      ? (tc.arguments as Record<string, unknown>)
      : undefined;
  const argsText = tc?.arguments !== undefined ? JSON.stringify(tc.arguments) : "";
  const searchable = `${step.content ?? ""}\n${argsText}`;

  if (spill.refs.length === 0) return true;
  if (spill.refs.some((ref) => searchable.includes(ref))) return true;

  if (/(?:^|\/)recall$/.test(toolName)) {
    const explicitKey = typeof argsObj?.key === "string" ? argsObj.key : undefined;
    // Explicit recall of a different key does not inspect this spill; key-less recall (list/search) does.
    if (explicitKey !== undefined) return spill.refs.includes(explicitKey);
    return true;
  }

  return false;
}

/**
 * Check whether any spilled/truncated tool observation in `priorSteps` omitted
 * records and was never subsequently inspected via `recall`, `file-read`, or
 * `shell-execute`. Returns a blocking check (`severity: "reject"`) so
 * `run-completed` cannot stamp `status: "success"` on uninspected truncated spills.
 */
export function uninspectedSpillCheck(
  priorSteps: readonly ReasoningStep[],
  terminatedBy: string | undefined,
  safetyRefusal: boolean,
):
  | {
      readonly name: "spilled-observation-inspected";
      readonly passed: false;
      readonly severity: "reject";
      readonly reason: "uninspected-spilled-observation";
    }
  | undefined {
  if (terminatedBy === "abstained" || safetyRefusal) return undefined;

  for (let i = 0; i < priorSteps.length; i++) {
    const spill = detectSpilledObservation(priorSteps[i]!, i);
    if (spill === undefined) continue;

    let inspected = false;
    for (let j = i + 1; j < priorSteps.length; j++) {
      if (stepInspectsSpill(priorSteps[j]!, spill)) {
        inspected = true;
        break;
      }
    }
    if (!inspected) {
      return {
        name: "spilled-observation-inspected",
        passed: false,
        severity: "reject",
        reason: "uninspected-spilled-observation",
      };
    }
  }

  return undefined;
}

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
