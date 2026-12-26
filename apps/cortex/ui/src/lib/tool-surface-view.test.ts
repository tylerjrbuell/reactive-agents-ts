import { describe, expect, test } from "bun:test";
import { foldToolSurface, type ToolSurfaceEventLike } from "@reactive-agents/ui-core";
import { filterToolSurface, toolSurfaceReasonText } from "./tool-surface-view.js";

const resolved: ToolSurfaceEventLike = {
  type: "ToolSurfaceResolvedEmitted",
  ts: 1,
  payload: {
    iteration: 1,
    visible: ["web-search", "recall"],
    callable: ["web-search"],
    reasons: [
      { tool: "shell-execute", reason: "hidden: classification-pruned (not required/relevant/allowed/meta)" },
      { tool: "recall", reason: "hidden: recall-overflow gate (no recallable key in window)" },
    ],
  },
};

describe("toolSurfaceReasonText", () => {
  test("puts known reason codes in plain words and keeps an unknown reason as recorded", () => {
    expect(toolSurfaceReasonText("hidden: forbidden-by-contract (declared deny-list)")).toContain("contract");
    expect(toolSurfaceReasonText("hidden: withheld by plan posture")).toContain("plan posture");
    expect(toolSurfaceReasonText("hidden: listed in the tool index (x; a call by name ships its full schema next turn)")).toContain("tool index");
    expect(toolSurfaceReasonText("visible: named by the task")).toBe("named by the task");
    expect(toolSurfaceReasonText("hidden: something new")).toBe("hidden: something new");
    expect(toolSurfaceReasonText("")).toBe("");
  });
});

describe("filterToolSurface", () => {
  test("matches a tool name or its reason, ignoring case and blank queries", () => {
    const rows = foldToolSurface([resolved])?.rows ?? [];
    expect(filterToolSurface(rows, "  ")).toHaveLength(rows.length);
    expect(filterToolSurface(rows, "SHELL").map((r) => r.name)).toEqual(["shell-execute"]);
    expect(filterToolSurface(rows, "overflow").map((r) => r.name)).toEqual(["recall"]);
    expect(filterToolSurface(rows, "not required or relevant").map((r) => r.name)).toEqual(["shell-execute"]);
    expect(filterToolSurface(rows, "zzz")).toEqual([]);
  });
});
