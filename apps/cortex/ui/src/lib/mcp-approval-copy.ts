import {
  pauseReasonCalloutOf,
  type ApprovalCardLabels,
  type PauseReasonKindWire,
} from "@reactive-agents/ui-core";
import { splitToolName } from "./tool-result-display.js";

/**
 * Explicit approval copy for MCP tools (`<server>/<tool>`): honors structured
 * `pauseReasonKind` when present (so read-only-hinted or rug-pull tools never
 * show a false "Unannotated" claim), falling back to the F8(a) unannotated copy
 * for legacy untyped requests.
 */
export function unannotatedMcpApprovalDetail(
  toolName: string,
  pauseReasonKind?: PauseReasonKindWire,
): string | undefined {
  if (pauseReasonKind !== undefined) {
    return pauseReasonCalloutOf({ toolName, pauseReasonKind });
  }
  const { server } = splitToolName(toolName);
  if (!server) return undefined;
  return `Unannotated MCP tool — approve or enable 'Trust read-only hints' on ${server}.`;
}

/**
 * Merge structured `pauseReasonKind` / MCP approval detail copy into an
 * `ApprovalCard` `labels` override.
 */
export function approvalLabelsForTool(
  toolName: string,
  base?: Partial<ApprovalCardLabels>,
  pauseReasonKind?: PauseReasonKindWire,
): Partial<ApprovalCardLabels> | undefined {
  const mcpDetail = unannotatedMcpApprovalDetail(toolName, pauseReasonKind);
  if (!mcpDetail) return base;
  const detail = base?.detail ? `${mcpDetail} ${base.detail}` : mcpDetail;
  return { ...base, detail };
}
