import { describe, expect, it } from "bun:test";
import {
  TOOL_POSTURE_OPTIONS,
  normalizeToolPosture,
  toolPostureBadgeText,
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
  skills: 3,
  disclosure: "discover",
};

describe("tool-posture UI helpers", () => {
  it("defines all 3 posture options with concise descriptions", () => {
    expect(TOOL_POSTURE_OPTIONS.map((o) => o.value)).toEqual(["auto", "read-only", "explicit"]);
    for (const opt of TOOL_POSTURE_OPTIONS) {
      expect(opt.label.length).toBeGreaterThan(0);
      expect(opt.description.length).toBeGreaterThan(10);
    }
    expect(toolPostureMeta("auto").label).toBe("Auto");
    expect(toolPostureMeta("read-only").label).toBe("Read-only");
    expect(toolPostureMeta("explicit").label).toBe("Explicit");
  });

  it("normalizes unknown values safely", () => {
    expect(normalizeToolPosture("auto")).toBe("auto");
    expect(normalizeToolPosture("read-only")).toBe("read-only");
    expect(normalizeToolPosture("explicit")).toBe("explicit");
    expect(normalizeToolPosture("something-else", "read-only")).toBe("read-only");
    expect(normalizeToolPosture(undefined)).toBe("auto");
  });

  it("formats live catalog badge counts for each posture", () => {
    expect(toolPostureBadgeText("auto", SAMPLE_SUMMARY, 2)).toBe("18 reachable");
    expect(toolPostureBadgeText("read-only", SAMPLE_SUMMARY, 2)).toBe("12 read-only");
    expect(toolPostureBadgeText("explicit", SAMPLE_SUMMARY, 3)).toBe("3/18 selected");
    expect(toolPostureBadgeText("explicit", null, 0)).toBe("0 selected");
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
});
