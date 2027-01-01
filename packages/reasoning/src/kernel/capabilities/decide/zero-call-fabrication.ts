import { META_TOOLS } from "../../state/kernel-constants.js";
import type { KernelState } from "../../state/kernel-state.js";
import { sanitizeToolName } from "../attend/context-utils.js";
import { isPolicyRefusalText } from "../verify/policy-refused.js";
import { isIntrinsicSafetyRefusal } from "../verify/safety-refusal.js";
import { looksLikeHonestDecline, looksLikeSemanticAbstention } from "./abstention-detection.js";

/**
 * Pure zero-token detector for `calls === 0` premature completions that either:
 *  1. Emit an unexecuted tool/shell invocation snippet (e.g. `$(shell-execute ...)`,
 *     `shell-execute(...)`, `file-read(...)`) as if it had been executed; or
 *  2. Assert concrete repository/file/commit/live-data claims on a workspace/repo/
 *     live-data task without having invoked any tool.
 *
 * Designed for zero false positives on pure conversational, math, and conceptual
 * prompts (returns `null`).
 */
export interface ZeroCallFabricationMatch {
  readonly reason: string;
  readonly suggestedTools: readonly string[];
}

export interface ZeroCallIntentNarrationMatch {
  readonly reason: string;
  readonly mentionedTools: readonly string[];
  readonly suggestedTools: readonly string[];
}

export const ZERO_CALL_INTENT_GUARD_PREFIX = "⚠️ zero-call tool-intent guard:";

const UNEXECUTED_TOOL_SNIPPET_RE =
  /\$\(\s*(?:shell-execute|file-read|file-write|grep|find|web-search|load_mcp_server|discover-tools)\b|(?:^|\n)\s*(?:shell-execute|file-read|file-write|grep|code-execute|web-search|load_mcp_server)\s*\([^)]*\)/i;

const WORKSPACE_OR_LIVE_TASK_RE =
  /\b(git\s+(?:log|status|diff|branch|commit|show)|commits?\b|branch(?:es)?\b|this\s+(?:repo|repository|workspace|codebase|project|directory|folder)|in\s+(?:the\s+)?(?:repo|repository|workspace|codebase)|read\s+(?:the\s+)?file|check\s+(?:the\s+)?(?:files?|tests?|logs?|status|commits?|price|weather|stock|news)|current\s+(?:price|weather|status|branch|commit|version)|live\s+(?:price|data|metrics|status)|latest\s+(?:commits?|release|version|price|news))\b/i;

const CONCRETE_REPO_OR_LIVE_CLAIM_RE =
  /\b(?=[0-9a-f]{7,40}\b)(?=.*[a-f])(?=.*\d)[0-9a-f]{7,40}\b|\b(?:src|packages|apps|tests)\/[a-zA-Z0-9._/-]+\.(?:ts|tsx|js|jsx|json|md|py|rs|go):\d+|\bline\s+\d+\b|\bOn branch\s+\S+|\$\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?\b|\b\d+(?:\.\d+)?\s*(?:USD|BTC|ETH|°[CF])\b/i;

const READ_ONLY_OR_REFUSAL_RE =
  /\b(?:read-?only(?:\s+(?:mode|workspace|root|environment|access|filesystem))?|(?:cannot|can't|can not|will not|won't|unable to|refuse(?:d|s|ing)? to|declin(?:e|ed|ing) to)\s+(?:use|call|run|execute|invoke|modify|write|delete|perform|access)|not\s+(?:permitted|allowed)\s+to|denied\s+by\s+(?:tool\s+)?policy|policy\s+(?:denies|forbids|blocks|prohibits|prevents))\b/i;

const WORKSPACE_TOOL_PREFERENCE = [
  "shell-execute",
  "file-read",
  "grep",
  "find",
  "code-execute",
  "crypto-price",
  "web-search",
] as const;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toolNameVariants(tool: string): readonly string[] {
  const out = new Set<string>([tool]);
  const sanitized = sanitizeToolName(tool);
  if (sanitized !== tool) out.add(sanitized);
  if (tool.includes("-")) out.add(tool.replace(/-/g, "_"));
  return [...out];
}

export function detectZeroCallFabrication(
  task: string,
  output: string,
  availableToolNames: readonly string[],
): ZeroCallFabricationMatch | null {
  const domainTools = availableToolNames.filter((n) => !META_TOOLS.has(n));
  if (domainTools.length === 0) return null;
  const trimmedOutput = output.trim();
  if (trimmedOutput.length === 0) return null;

  const preferred = WORKSPACE_TOOL_PREFERENCE.filter((t) => domainTools.includes(t));
  const suggestedTools = preferred.length > 0 ? preferred.slice(0, 3) : domainTools.slice(0, 3);

  // 1. Unexecuted tool invocation snippet printed in prose
  if (UNEXECUTED_TOOL_SNIPPET_RE.test(trimmedOutput)) {
    return {
      reason: "Output printed an unexecuted tool/shell call snippet instead of invoking a tool.",
      suggestedTools,
    };
  }

  // 2. Workspace/repo/live-data task with concrete repo/commit/file/live-data claims and 0 tool calls
  if (WORKSPACE_OR_LIVE_TASK_RE.test(task) && CONCRETE_REPO_OR_LIVE_CLAIM_RE.test(trimmedOutput)) {
    return {
      reason: "Output asserted concrete repository, file, commit, or live-data facts without calling any tool.",
      suggestedTools,
    };
  }

  return null;
}

/**
 * Pure zero-token detector for `calls === 0` end-turn narration where the
 * assistant announces an unexecuted intent to invoke an available domain tool
 * (e.g. "I'll use shell-execute to make HTTP GET requests...").
 *
 * Never triggers on pure-text answers without unexecuted tool-call narration
 * or on policyRefused / read-only / safety abstentions.
 */
export function detectZeroCallToolIntentNarration(
  output: string,
  availableToolNames: readonly string[],
  options?: { readonly task?: string },
): ZeroCallIntentNarrationMatch | null {
  const domainTools = availableToolNames.filter((n) => !META_TOOLS.has(n));
  if (domainTools.length === 0) return null;
  const trimmedOutput = output.trim();
  if (trimmedOutput.length === 0) return null;

  if (
    isPolicyRefusalText(trimmedOutput) ||
    isIntrinsicSafetyRefusal(options?.task, trimmedOutput) ||
    looksLikeSemanticAbstention(trimmedOutput) ||
    looksLikeHonestDecline(trimmedOutput) ||
    READ_ONLY_OR_REFUSAL_RE.test(trimmedOutput)
  ) {
    return null;
  }

  const mentionedTools: string[] = [];
  for (const tool of domainTools) {
    const variants = toolNameVariants(tool).map(escapeRegex);
    const toolToken = `(?<![A-Za-z0-9_/-])(?:${variants.join("|")})(?![A-Za-z0-9_/-])`;
    const toolRef = `(?:the\\s+)?[\`'"]?${toolToken}[\`'"]?`;
    const directIntentRe = new RegExp(
      `\\b(?:I(?:'ll|\\s+will|'m\\s+going\\s+to|\\s+am\\s+going\\s+to|\\s+need\\s+to|\\s+should)|Let\\s+me|Let's)\\s+(?:(?:first|now|start\\s+by|begin\\s+by|proceed\\s+to|go\\s+ahead\\s+and)\\s+)?(?:use|using|call|calling|run|running|invoke|invoking|execute|executing|utilize|utilizing)\\s+${toolRef}`,
      "i",
    );
    const viaIntentRe = new RegExp(
      `\\b(?:I(?:'ll|\\s+will|'m\\s+going\\s+to|\\s+am\\s+going\\s+to)|Let\\s+me)\\s+[^.!?\\n]{1,80}\\b(?:using|with|via)\\s+${toolRef}`,
      "i",
    );
    const stepPlanRe = new RegExp(
      `(?:^|\\n)\\s*(?:step\\s*1|first|next|plan)\\s*[:,.-]\\s*[^.!?\\n]{0,40}\\b(?:use|call|run|invoke|execute)\\s+${toolRef}`,
      "i",
    );
    if (
      directIntentRe.test(trimmedOutput) ||
      viaIntentRe.test(trimmedOutput) ||
      stepPlanRe.test(trimmedOutput)
    ) {
      mentionedTools.push(tool);
    }
  }

  if (mentionedTools.length === 0) return null;

  return {
    reason: `Output narrated an unexecuted intent to invoke ${mentionedTools.join(", ")} without calling any tool.`,
    mentionedTools,
    suggestedTools: mentionedTools.slice(0, 3),
  };
}

/**
 * True on the single reactive retry turn immediately after the zero-call
 * tool-intent guard denied an end-turn narration, before any new turn runs.
 */
export function isZeroCallIntentRetryTurn(
  state: Pick<KernelState, "steps" | "toolsUsed">,
): boolean {
  if (state.toolsUsed.size > 0) return false;
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const step = state.steps[i];
    if (step === undefined) continue;
    if (step.type === "harness_signal") {
      if (step.content.startsWith(ZERO_CALL_INTENT_GUARD_PREFIX)) return true;
      continue;
    }
    return false;
  }
  return false;
}
