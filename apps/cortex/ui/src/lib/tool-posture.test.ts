import { describe, expect, it } from "bun:test";
import {
  CANONICAL_APPROVAL_POSTURES,
  TOOL_POSTURE_OPTIONS,
  computePosturePopoverPosition,
  fetchToolCatalogSummary,
  formatMcpSummaryLabel,
  normalizeToolPosture,
  postureDisclosureNote,
  postureRuntimeSummary,
  postureShellSummary,
  postureToolsBadge,
  toolPostureBadgeText,
  toolPostureEmptyStateCopy,
  toolPostureMeta,
  type ToolCatalogSummary,
} from "./tool-posture.js";
import { policySummaryToPosture, postureToAutonomy, postureLabel } from "./autonomics.js";

const SAMPLE_SUMMARY: ToolCatalogSummary = {
  reachableTools: 18,
  readOnlyTools: 12,
  mutatingTools: 6,
  mcpServers: 2,
  mcpTools: 5,
  mcpServersAvailable: 2,
  mcpToolsCached: 5,
  mcpServersConnected: 0,
  mcpToolsActive: 0,
  skills: 3,
  disclosure: "discover",
};

describe("tool-posture UI helpers", () => {
  it("defines all 5 canonical postures plus legacy explicit with compact pill labels and honest tooltips", () => {
    expect(CANONICAL_APPROVAL_POSTURES).toEqual([
      "read-only",
      "require-approval",
      "edits-only",
      "auto",
      "answer-for-me",
    ]);
    expect(TOOL_POSTURE_OPTIONS.map((o) => o.value)).toEqual([
      "read-only",
      "require-approval",
      "edits-only",
      "auto",
      "answer-for-me",
      "explicit",
    ]);
    for (const opt of TOOL_POSTURE_OPTIONS) {
      expect(opt.label.length).toBeGreaterThan(0);
      expect(opt.shortLabel.length).toBeGreaterThan(0);
      expect(opt.description.length).toBeGreaterThan(10);
      expect(opt.tooltip.length).toBeGreaterThan(10);
    }
    expect(toolPostureMeta("read-only").shortLabel).toBe("Read-only");
    expect(toolPostureMeta("require-approval").shortLabel).toBe("Ask");
    expect(toolPostureMeta("edits-only").shortLabel).toBe("Edits");
    expect(toolPostureMeta("auto").shortLabel).toBe("Auto");
    expect(toolPostureMeta("answer-for-me").shortLabel).toBe("Judge");
    expect(toolPostureMeta("answer-for-me").tooltip).toBe("Auto lean coding core + System-1 judge approvals when enabled");
    expect(toolPostureMeta("explicit").label).toBe("Explicit");
    // Wave 3.4 runtime truth: Auto and Read-only both describe their shell access accurately
    expect(toolPostureMeta("auto").description).toContain("classified host shell");
    expect(toolPostureMeta("auto").description).toContain("Lean coding core");
    expect(toolPostureMeta("read-only").description).toContain("Read-only scoped shell");
    expect(toolPostureMeta("read-only").description).toContain("zero mutations");
  });

  it("normalizes unknown values safely", () => {
    for (const p of [...CANONICAL_APPROVAL_POSTURES, "explicit"] as const) {
      expect(normalizeToolPosture(p)).toBe(p);
    }
    expect(normalizeToolPosture("something-else", "read-only")).toBe("read-only");
    expect(normalizeToolPosture(undefined)).toBe("auto");
  });

  it("formats live catalog badge counts as active vs lazy for each posture (never misleading reachable totals)", () => {
    expect(toolPostureBadgeText("auto", SAMPLE_SUMMARY, 2)).toBe("7 active · 7 lazy");
    expect(toolPostureBadgeText("require-approval", SAMPLE_SUMMARY, 2)).toBe("0 active · 18 lazy");
    expect(toolPostureBadgeText("edits-only", SAMPLE_SUMMARY, 2)).toBe("0 active · 18 lazy");
    expect(toolPostureBadgeText("answer-for-me", SAMPLE_SUMMARY, 2)).toBe("7 active · 7 lazy");
    expect(toolPostureBadgeText("read-only", SAMPLE_SUMMARY, 2)).toBe("8 active · 5 lazy");
    expect(toolPostureBadgeText("explicit", SAMPLE_SUMMARY, 3)).toBe("3 active");
    expect(toolPostureBadgeText("explicit", null, 0)).toBe("0 active");
    expect(formatMcpSummaryLabel(SAMPLE_SUMMARY)).toBe("2 MCP (0 connected)");
  });

  it("preserves available vs connected MCP counts from summary API", async () => {
    const fetched = await fetchToolCatalogSummary("http://example.test", async () =>
      new Response(
        JSON.stringify({
          reachableTools: 155,
          readOnlyTools: 144,
          mutatingTools: 11,
          mcpServers: 8,
          mcpTools: 146,
          mcpServersAvailable: 8,
          mcpToolsCached: 146,
          mcpServersConnected: 1,
          mcpToolsActive: 2,
          skills: 0,
          disclosure: "discover",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    expect(fetched?.mcpServersAvailable).toBe(8);
    expect(fetched?.mcpToolsCached).toBe(146);
    expect(fetched?.mcpServersConnected).toBe(1);
    expect(fetched?.mcpToolsActive).toBe(2);
    expect(fetched ? formatMcpSummaryLabel(fetched) : "").toBe("8 MCP (1 connected)");
  });

  it("preserves backwards compatibility with autonomics posture helpers", () => {
    expect(postureToAutonomy("auto").defaultAction).toBe("allow");
    expect(postureToAutonomy("auto").tools?.requireApproval).toContain("file-write");
    expect(postureToAutonomy("read-only").tools?.deny).toContain("file-write");
    expect(postureToAutonomy("explicit").defaultAction).toBe("deny");

    expect(
      policySummaryToPosture({
        defaultAction: "allow",
        toolRuleCount: 1,
        allowedTools: [],
        deniedTools: [],
        requireApprovalTools: ["file-write"],
      }),
    ).toBe("auto");

    expect(
      policySummaryToPosture({
        defaultAction: "allow",
        toolRuleCount: 1,
        allowedTools: [],
        deniedTools: ["file-write"],
        requireApprovalTools: [],
      }),
    ).toBe("read-only");

    expect(postureLabel(null)).toBe("External ledger");
    expect(postureLabel(null, "auto")).toBe("Auto");
  });

  it("returns accurate Chat empty-state subtitle copy and Tools-tab posture summaries for each tool posture", () => {
    expect(toolPostureEmptyStateCopy("auto")).toContain("Lean coding core");
    expect(toolPostureEmptyStateCopy("auto")).toContain("classified host shell");
    expect(toolPostureEmptyStateCopy("read-only")).toContain("Read-only scoped shell");
    expect(toolPostureEmptyStateCopy("read-only")).toContain("Mutations are blocked");
    expect(toolPostureEmptyStateCopy("require-approval")).toContain("asks for approval");
    expect(toolPostureEmptyStateCopy("edits-only")).toContain("workspace file edits");
    expect(toolPostureEmptyStateCopy("answer-for-me")).toBe(
      "Auto lean coding core + System-1 judge approvals when enabled.",
    );
    expect(toolPostureEmptyStateCopy("explicit")).toBe(
      "Only the tools selected below are enabled for this session.",
    );

    expect(postureRuntimeSummary("auto")).toContain("classified host shell");
    expect(postureRuntimeSummary("read-only")).toContain("Read-only scoped shell");
    expect(postureShellSummary("auto")).toContain("Classified host shell is already active");
    expect(postureShellSummary("read-only")).toContain("Read-only scoped shell");
    expect(postureShellSummary("explicit")).toBeUndefined();
    expect(postureToolsBadge("auto", 1)).toBe("Auto · lean core");
    expect(postureToolsBadge("read-only", 1)).toBe("Read-only · scoped shell");
    expect(postureToolsBadge("explicit", 3)).toBe("3 selected");
    expect(postureDisclosureNote("auto")).toContain("managed by Auto posture");
    expect(postureDisclosureNote("read-only")).toContain("managed by Read-only posture");
    expect(postureDisclosureNote("explicit")).toBeUndefined();
  });

  it("computes fixed viewport-clamped popover coordinates above the trigger", () => {
    const pos = computePosturePopoverPosition(
      { left: 24, top: 640, bottom: 662, width: 110, height: 22 },
      { width: 1280, height: 800 },
    );
    expect(pos.placement).toBe("above");
    expect(pos.left).toBe(24);
    expect(pos.bottom).toBe(800 - 640 + 8);
    expect(pos.top).toBeUndefined();

    // Clamps horizontally when near the right viewport edge
    const rightEdge = computePosturePopoverPosition(
      { left: 1120, top: 640, bottom: 662, width: 110, height: 22 },
      { width: 1280, height: 800 },
    );
    expect(rightEdge.left).toBe(1280 - 300 - 12);

    // Falls back below when near the top of the viewport
    const nearTop = computePosturePopoverPosition(
      { left: 4, top: 80, bottom: 102, width: 110, height: 22 },
      { width: 1280, height: 800 },
    );
    expect(nearTop.placement).toBe("below");
    expect(nearTop.left).toBe(12);
    expect(nearTop.top).toBe(102 + 8);
    expect(nearTop.bottom).toBeUndefined();
  });
});
