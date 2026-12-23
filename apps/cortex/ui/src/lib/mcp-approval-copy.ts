import type { ApprovalCardLabels } from "@reactive-agents/ui-core";
import { splitToolName } from "./tool-result-display.js";

/**
 * Explicit F8(a) approval copy for MCP tools (`<server>/<tool>`): tells the operator why an
 * unannotated MCP tool paused for approval and names the 1-click toggle on that server.
 */
export function unannotatedMcpApprovalDetail(toolName: string): string | undefined {
  const { server } = splitToolName(toolName);
  if (!server) return undefined;
  return `Unannotated MCP tool — approve or enable 'Trust read-only hints' on ${server}.`;
}

/**
 * Merge MCP F8(a) approval detail copy into an `ApprovalCard` `labels` override.
 * Non-MCP tools keep `base` unchanged.
 */
export function approvalLabelsForTool(
  toolName: string,
  base?: Partial<ApprovalCardLabels>,
): Partial<ApprovalCardLabels> | undefined {
  const mcpDetail = unannotatedMcpApprovalDetail(toolName);
  if (!mcpDetail) return base;
  const detail = base?.detail ? `${mcpDetail} ${base.detail}` : mcpDetail;
  return { ...base, detail };
}
