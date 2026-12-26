import { META_TOOLS } from "../../state/kernel-constants.js";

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

const UNEXECUTED_TOOL_SNIPPET_RE =
  /\$\(\s*(?:shell-execute|file-read|file-write|grep|find|web-search|load_mcp_server|discover-tools)\b|(?:^|\n)\s*(?:shell-execute|file-read|file-write|grep|code-execute|web-search|load_mcp_server)\s*\([^)]*\)/i;

const WORKSPACE_OR_LIVE_TASK_RE =
  /\b(git\s+(?:log|status|diff|branch|commit|show)|commits?\b|branch(?:es)?\b|this\s+(?:repo|repository|workspace|codebase|project|directory|folder)|in\s+(?:the\s+)?(?:repo|repository|workspace|codebase)|read\s+(?:the\s+)?file|check\s+(?:the\s+)?(?:files?|tests?|logs?|status|commits?|price|weather|stock|news)|current\s+(?:price|weather|status|branch|commit|version)|live\s+(?:price|data|metrics|status)|latest\s+(?:commits?|release|version|price|news))\b/i;

const CONCRETE_REPO_OR_LIVE_CLAIM_RE =
  /\b(?=[0-9a-f]{7,40}\b)(?=.*[a-f])(?=.*\d)[0-9a-f]{7,40}\b|\b(?:src|packages|apps|tests)\/[a-zA-Z0-9._/-]+\.(?:ts|tsx|js|jsx|json|md|py|rs|go):\d+|\bline\s+\d+\b|\bOn branch\s+\S+|\$\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?\b|\b\d+(?:\.\d+)?\s*(?:USD|BTC|ETH|°[CF])\b/i;

const WORKSPACE_TOOL_PREFERENCE = [
  "shell-execute",
  "file-read",
  "grep",
  "find",
  "code-execute",
  "crypto-price",
  "web-search",
] as const;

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
