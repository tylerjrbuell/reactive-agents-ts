import { describe, it, expect } from "bun:test";
import { evaluateToolPolicy, toolPolicyFromInput } from "../src/kernel/capabilities/act/tool-observe.js";
import type { ReasoningStep, StepId } from "../src/types/step.js";

function isToolBlocked(
  toolName: string,
  allowedTools: readonly string[],
  metaTools: ReadonlySet<string>,
): boolean {
  if (allowedTools.length === 0) return false;
  if (metaTools.has(toolName)) return false;
  return !allowedTools.includes(toolName);
}

const META = new Set(["final-answer", "task-complete", "brief", "pulse", "recall", "find", "context-status"]);

describe("act allowedTools gate", () => {
  it("blocks non-allowed user tools", () => {
    expect(isToolBlocked("web-search", ["crypto-price"], META)).toBe(true);
  });

  it("allows tools in allowedTools", () => {
    expect(isToolBlocked("crypto-price", ["crypto-price", "web-search"], META)).toBe(false);
  });

  it("never blocks meta-tools", () => {
    expect(isToolBlocked("final-answer", ["crypto-price"], META)).toBe(false);
    expect(isToolBlocked("recall", ["crypto-price"], META)).toBe(false);
  });

  it("blocks nothing when allowedTools is empty", () => {
    expect(isToolBlocked("anything", [], META)).toBe(false);
  });
});

// Item 289 / B6: <server>/* prefix globs and dynamically loaded load_mcp_server tools.
describe("evaluateToolPolicy & toolPolicyFromInput — lazy MCP + prefix globs (Item 289 / B6)", () => {
  const step = (type: ReasoningStep["type"], content = "", metadata?: ReasoningStep["metadata"]): ReasoningStep => ({
    id: `s-${Math.random()}` as StepId,
    type,
    content,
    timestamp: new Date(),
    ...(metadata ? { metadata } : {}),
  });

  it("matches <server>/* prefix while blocking other servers", () => {
    expect(evaluateToolPolicy("demo-mcp/search", { allowedTools: ["demo-mcp/*"] })).toEqual({ blocked: false });
    const blocked = evaluateToolPolicy("other-mcp/delete", { allowedTools: ["demo-mcp/*"] });
    expect(blocked.blocked).toBe(true);
    if (blocked.blocked) expect(blocked.message).toContain("is not in allowedTools");
  });

  it("allows freshly loaded server tools after load_mcp_server succeeds when load_mcp_server is in allowedTools", () => {
    const loadSteps: readonly ReasoningStep[] = [
      step("action", 'load_mcp_server({"server":"demo-mcp"})', {
        toolCall: { id: "c-load", name: "load_mcp_server", arguments: { server: "demo-mcp" } },
        toolUsed: "load_mcp_server",
      }),
      step(
        "observation",
        JSON.stringify({
          loaded: true,
          live: true,
          serverId: "srv-demo",
          name: "demo-mcp",
          toolCount: 2,
          sampleTools: ["demo-mcp/search", "demo-mcp/get"],
        }),
        {
          toolCallId: "c-load",
          observationResult: {
            toolName: "load_mcp_server",
            displayText: "loaded demo-mcp",
            success: true,
            category: "tool-call",
          },
        },
      ),
    ];

    const policy = toolPolicyFromInput({ allowedTools: ["file-read", "load_mcp_server"] }, undefined, loadSteps);
    expect(evaluateToolPolicy("demo-mcp/search", policy)).toEqual({ blocked: false });
    expect(evaluateToolPolicy("other-mcp/delete", policy).blocked).toBe(true);
  });

  it("does NOT allow tools when load_mcp_server returned loaded: false", () => {
    const failedLoadSteps: readonly ReasoningStep[] = [
      step(
        "observation",
        JSON.stringify({ loaded: false, live: false, name: "demo-mcp", error: "connection refused" }),
        {
          toolCallId: "c-fail",
          observationResult: {
            toolName: "load_mcp_server",
            displayText: "failed",
            success: true,
            category: "tool-call",
          },
        },
      ),
    ];

    const policy = toolPolicyFromInput({ allowedTools: ["file-read", "load_mcp_server"] }, undefined, failedLoadSteps);
    expect(evaluateToolPolicy("demo-mcp/search", policy).blocked).toBe(true);
  });
});
