import type { ReasoningStep } from "../../../types/index.js";

declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /** Stored tool-result refs that the assembly curator projected in full inline. */
    readonly inlineProjectedRefs?: readonly string[];
  }
}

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

const DOCS_OR_PROSE_TOOL_RE =
  /(?:docs?|get_doc|search_docs|wiki|web-search|http-get|fetch|browse|search|query|list|read|get)/i;
const LOCAL_FILE_OR_SHELL_TOOL_RE =
  /(?:^|\/)(?:file-(?:read|write|edit|list|search|glob|delete)|(?:read|write|edit|patch)-file|shell-execute|code-execute|terminal|bash|exec|run-command|grep|glob|ls)$/i;
const STRICT_EXACT_TASK_RE =
  /\b(sum|total|count|average|avg|min|max|exact|json|csv|yaml|sql|table|all \d+|every single|list all|extract all|verify all|catalog\.json|schema)\b/i;

function isConversationalResearchTool(toolName: string | undefined): boolean {
  if (toolName === undefined || toolName.length === 0) return false;
  if (LOCAL_FILE_OR_SHELL_TOOL_RE.test(toolName)) return false;
  return (
    DOCS_OR_PROSE_TOOL_RE.test(toolName) ||
    toolName.includes("/") ||
    toolName.startsWith("mcp-")
  );
}

interface SpilledObservation {
  readonly index: number;
  readonly refs: readonly string[];
  readonly toolName?: string;
  readonly toolTargetKey?: string;
}

export interface UninspectedSpillOptions {
  /** Stored keys / refs whose full payload was shipped inline to the model. */
  readonly inlineRefs?: ReadonlySet<string>;
  /** Whether `recall` is available on the run's tool surface (defaults to `true`). */
  readonly recallAvailable?: boolean;
  /** User task / prompt text; used to distinguish conversational docs/prose questions from strict quantitative/structured tasks. */
  readonly task?: string;
  /** True when the run declares requiredTools or file deliverables in its contract. */
  readonly hasStrictContract?: boolean;
}

const TARGET_ARG_KEYS = [
  "owner",
  "repo",
  "repository",
  "path",
  "file",
  "filePath",
  "url",
  "uri",
  "location",
  "query",
  "q",
  "command",
  "cmd",
  "id",
  "page_id",
  "database_id",
  "website_id",
  "websiteId",
  "page",
  "cursor",
  "offset",
] as const;

function stableTargetFingerprint(args: unknown): string {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args === undefined ? "" : String(args);
  }
  const obj = args as Record<string, unknown>;
  const targetPairs: [string, unknown][] = [];
  for (const key of TARGET_ARG_KEYS) {
    if (key in obj && obj[key] !== undefined) targetPairs.push([key, obj[key]]);
  }
  if (targetPairs.length > 0) return JSON.stringify(targetPairs);
  const allPairs = Object.keys(obj)
    .sort()
    .map((k) => [k, obj[k]] as const);
  return JSON.stringify(allPairs);
}

function findToolTargetKey(
  priorSteps: readonly ReasoningStep[],
  obsIndex: number,
  toolName: string | undefined,
  toolCallId: string | undefined,
): string | undefined {
  if (toolName === undefined) return undefined;
  let actionArgs: unknown;
  let foundAction = false;
  if (toolCallId !== undefined) {
    for (let k = obsIndex - 1; k >= 0; k--) {
      const s = priorSteps[k]!;
      if (s.type !== "action") continue;
      const tc = s.metadata?.toolCall as { readonly id?: unknown; readonly arguments?: unknown } | undefined;
      if (tc?.id === toolCallId) {
        actionArgs = tc.arguments;
        foundAction = true;
        break;
      }
    }
  }
  if (!foundAction) {
    for (let k = obsIndex - 1; k >= 0; k--) {
      const s = priorSteps[k]!;
      if (s.type !== "action") continue;
      if (extractToolName(s) === toolName) {
        const tc = s.metadata?.toolCall as { readonly arguments?: unknown } | undefined;
        actionArgs = tc?.arguments;
        foundAction = true;
        break;
      }
    }
  }
  if (!foundAction) return undefined;
  return `${toolName}::${stableTargetFingerprint(actionArgs)}`;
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

function detectSpilledObservation(
  priorSteps: readonly ReasoningStep[],
  step: ReasoningStep,
  index: number,
): SpilledObservation | undefined {
  if (step.type !== "observation") return undefined;
  const toolName = extractToolName(step);
  if (toolName === "recall") return undefined;

  const meta = step.metadata as Readonly<Record<string, unknown>> | undefined;
  if (meta?.shippedInline === true) return undefined;

  const storedKey =
    typeof meta?.storedKey === "string" && meta.storedKey.length > 0 ? meta.storedKey : undefined;
  const resultTruncated = meta?.resultTruncated === true;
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

  const handleFromContent =
    TRUNCATED_PREVIEW_MARKER_RE.test(content) ? SPILL_HANDLE_RE.exec(content)?.[1] : undefined;
  const handleFromPath = spilledPath !== undefined ? SPILL_HANDLE_RE.exec(spilledPath)?.[1] : undefined;
  const handleMatch = handleFromContent ?? handleFromPath;

  if (storedKey === undefined && !resultTruncated && spilledPath === undefined && handleMatch === undefined) {
    return undefined;
  }

  const refs: string[] = [];
  if (storedKey !== undefined) refs.push(storedKey);
  if (spilledPath !== undefined && !refs.includes(spilledPath)) refs.push(spilledPath);
  if (handleMatch !== undefined && !refs.includes(handleMatch)) refs.push(handleMatch);
  const toolCallId = typeof meta?.toolCallId === "string" ? meta.toolCallId : undefined;
  const toolTargetKey = findToolTargetKey(priorSteps, index, toolName, toolCallId);
  return {
    index,
    refs,
    ...(toolName !== undefined ? { toolName } : {}),
    ...(toolTargetKey !== undefined ? { toolTargetKey } : {}),
  };
}

/** True when a tool_result message text does NOT look like a truncated/spilled preview. */
export function isInlineUncompressedResult(content: string): boolean {
  return !TRUNCATED_PREVIEW_MARKER_RE.test(content) && !SPILLED_TO_DISK_RE.test(content);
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
  opts?: UninspectedSpillOptions,
):
  | {
      readonly name: "spilled-observation-inspected";
      readonly passed: false;
      readonly severity: "reject" | "warn";
      readonly reason: "uninspected-spilled-observation";
    }
  | undefined {
  if (terminatedBy === "abstained" || safetyRefusal || opts?.recallAvailable === false) {
    return undefined;
  }

  const inlineRefs = opts?.inlineRefs;
  const evaluated: Array<{ readonly spill: SpilledObservation; readonly inspected: boolean }> = [];

  for (let i = 0; i < priorSteps.length; i++) {
    const spill = detectSpilledObservation(priorSteps, priorSteps[i]!, i);
    if (spill === undefined) continue;

    const shippedInline =
      inlineRefs !== undefined && spill.refs.some((ref) => inlineRefs.has(ref));
    let inspected = shippedInline;
    if (!inspected) {
      for (let j = i + 1; j < priorSteps.length; j++) {
        if (stepInspectsSpill(priorSteps[j]!, spill)) {
          inspected = true;
          break;
        }
      }
    }
    evaluated.push({ spill, inspected });
  }

  const uninspected: SpilledObservation[] = [];
  for (let idx = 0; idx < evaluated.length; idx++) {
    const entry = evaluated[idx]!;
    if (entry.inspected) continue;

    // Supersede an earlier duplicate spill from the same tool+target when a newer spill was inspected.
    const superseded =
      entry.spill.toolTargetKey !== undefined &&
      evaluated
        .slice(idx + 1)
        .some(
          (newer) =>
            newer.inspected && newer.spill.toolTargetKey === entry.spill.toolTargetKey,
        );
    if (superseded) continue;

    uninspected.push(entry.spill);
  }

  if (uninspected.length === 0) return undefined;

  const taskText = opts?.task?.trim() ?? "";
  const conversationalResearchTurn =
    opts?.hasStrictContract !== true &&
    taskText.length > 0 &&
    !STRICT_EXACT_TASK_RE.test(taskText) &&
    uninspected.every((s) => isConversationalResearchTool(s.toolName));

  return {
    name: "spilled-observation-inspected",
    passed: false,
    severity: conversationalResearchTurn ? "warn" : "reject",
    reason: "uninspected-spilled-observation",
  };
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
