import { describe, expect, it } from "bun:test";
import { approvalLabelsForTool, unannotatedMcpApprovalDetail } from "./mcp-approval-copy.js";

describe("mcp-approval-copy (F8a)", () => {
  it("returns explicit F8(a) copy naming the MCP server for server/tool names", () => {
    expect(unannotatedMcpApprovalDetail("context7/query-docs")).toBe(
      "Unannotated MCP tool — approve or enable 'Trust read-only hints' on context7.",
    );
    expect(unannotatedMcpApprovalDetail("notion/search")).toBe(
      "Unannotated MCP tool — approve or enable 'Trust read-only hints' on notion.",
    );
  });

  it("returns undefined for non-MCP built-in tools", () => {
    expect(unannotatedMcpApprovalDetail("shell-execute")).toBeUndefined();
    expect(unannotatedMcpApprovalDetail("file-write")).toBeUndefined();
  });

  it("merges MCP detail into base ApprovalCard labels without altering non-MCP tools", () => {
    const base = { detail: "The run is paused until you decide; approve to continue.", note: "Nothing runs until you approve." };
    expect(approvalLabelsForTool("shell-execute", base)).toBe(base);
    expect(approvalLabelsForTool("shell-execute")).toBeUndefined();

    const liveMcp = approvalLabelsForTool("context7/query-docs");
    expect(liveMcp).toEqual({
      detail: "Unannotated MCP tool — approve or enable 'Trust read-only hints' on context7.",
    });

    const durableMcp = approvalLabelsForTool("context7/query-docs", base);
    expect(durableMcp).toEqual({
      detail: "Unannotated MCP tool — approve or enable 'Trust read-only hints' on context7. The run is paused until you decide; approve to continue.",
      note: "Nothing runs until you approve.",
    });
  });
});
