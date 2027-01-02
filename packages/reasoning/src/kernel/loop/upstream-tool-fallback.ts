import type { TaskContract } from "@reactive-agents/core";
import type { ReasoningStep } from "../../types/index.js";
import type { RunContract } from "../contract/run-contract.js";
import { executedToolResults, type RunLedger } from "../ledger/run-ledger.js";
import { GUARD_OBSERVATION_TAG } from "../state/kernel-constants.js";
import { toolEvidence, type ToolEvidence } from "../capabilities/verify/requirement-state.js";

const UPSTREAM_ERROR_PATTERNS: readonly RegExp[] = [
  /\bHTTP\s*(?:status\s*)?(?:4\d{2}|5\d{2})\b/i,
  /\b(?:status\s*code|status)\s*[:=]?\s*(?:400|401|403|404|408|410|429|500|502|503|504)\b/i,
  /\b(?:403|404|408|410|429|500|502|503|504)\b[^\n]{0,40}\b(?:not\s+found|forbidden|unauthorized|bad\s+gateway|service\s+unavailable|gateway\s+timeout|too\s+many\s+requests|internal\s+server\s+error|error)\b/i,
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch\s+failed|network\s+error|upstream\s+(?:error|failed|unavailable)|rate\s+limit|timed?\s*out|service\s+unavailable|connection\s+(?:refused|reset|closed))\b/i,
  /\b(?:mcp\s+(?:tool\s+)?error|remote\s+(?:server|api|endpoint)\s+error)\b/i,
];

export function isUpstreamToolErrorText(text: string | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return UPSTREAM_ERROR_PATTERNS.some((re) => re.test(text));
}

export function isCallerExplicitRequiredTool(
  toolName: string,
  taskContract?: TaskContract,
  runContract?: RunContract,
): boolean {
  if (
    taskContract?.tools?.some(
      (t) => t.kind === "required" && typeof t.name === "string" && t.name === toolName,
    )
  ) {
    return true;
  }
  return (
    runContract?.requirements.some(
      (r) =>
        r.spec.condition?.kind === "ToolCalled" &&
        r.spec.condition.tool === toolName &&
        r.provenance?.source === "task-contract",
    ) ?? false
  );
}

export function failedWithUpstreamError(
  toolName: string,
  steps?: readonly ReasoningStep[],
  ledger?: RunLedger,
): boolean {
  if (steps !== undefined) {
    for (const s of steps) {
      if (s.type !== "observation" || s.metadata?.frameworkInstrumentation === GUARD_OBSERVATION_TAG) continue;
      const obs = s.metadata?.observationResult;
      if (obs?.toolName !== toolName || obs.success !== false) continue;
      if (obs.failureKind === "timed-out") return true;
      if (isUpstreamToolErrorText(s.content) || isUpstreamToolErrorText(obs.displayText)) return true;
    }
  }
  if (ledger !== undefined) {
    for (const entry of executedToolResults(ledger)) {
      if (entry.toolName !== toolName || entry.success !== false) continue;
      if (isUpstreamToolErrorText(entry.preview)) return true;
    }
  }
  return false;
}

export interface UpstreamFallbackContext {
  readonly steps?: readonly ReasoningStep[];
  readonly ledger?: RunLedger;
  readonly evidence?: ToolEvidence;
  readonly runContract?: RunContract;
  readonly taskContract?: TaskContract;
}

export function isExcusedUpstreamRequiredTool(
  toolName: string,
  ctx: UpstreamFallbackContext,
): boolean {
  if (isCallerExplicitRequiredTool(toolName, ctx.taskContract, ctx.runContract)) return false;
  const ev = ctx.evidence ?? toolEvidence(ctx.ledger);
  if (!ev.substantive) return false;
  if (toolName === "discover-tools") return true;
  if ((ev.successfulCounts[toolName] ?? 0) > 0) return false;
  if ((ev.attemptedCounts[toolName] ?? 0) === 0) return false;
  return failedWithUpstreamError(toolName, ctx.steps, ctx.ledger);
}

export function filterEffectiveRequiredTools(
  requiredTools: readonly string[],
  ctx: UpstreamFallbackContext,
): readonly string[] {
  return requiredTools.filter((t) => !isExcusedUpstreamRequiredTool(t, ctx));
}
