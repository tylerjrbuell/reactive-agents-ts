import { describe, expect, test } from "bun:test";
import { filterToolSurface, foldToolSurface, toolSurfaceReasonText, type ToolSurfaceEventLike } from "../src/index.js";

// Field names are those of core `ToolSurfaceResolvedEmitted` (`harness-events.ts`).
const resolved = (iteration: number, extra: Record<string, unknown> = {}): ToolSurfaceEventLike => ({
  type: "ToolSurfaceResolvedEmitted",
  ts: 100 + iteration,
  payload: {
    taskId: "run-1",
    iteration,
    timestamp: 100 + iteration,
    visible: ["web-search", "file-read", "recall"],
    callable: ["web-search", "file-read"],
    reasons: [
      { tool: "web-search", reason: "visible: named by the task" },
      { tool: "shell-execute", reason: "hidden: classification-pruned (not required/relevant/allowed/meta)" },
      { tool: "final-answer", reason: "hidden: final-answer not offered yet (required tools pending)" },
      { tool: "recall", reason: "hidden: recall-overflow gate (no recallable key in window)" },
    ],
    ...extra,
  },
});

describe("foldToolSurface", () => {
  test("a run without the event has no surface (not an error)", () => {
    expect(foldToolSurface([])).toBeUndefined();
    expect(foldToolSurface([{ type: "AgentStarted", payload: {}, ts: 1 }])).toBeUndefined();
  });

  test("lists callable, listed-only and hidden tools with each tool's reason", () => {
    const view = foldToolSurface([resolved(1)]);
    expect(view?.iteration).toBe(1);
    const byName = Object.fromEntries((view?.rows ?? []).map((r) => [r.name, r]));
    expect(byName["web-search"]).toMatchObject({ status: "callable", reason: "visible: named by the task" });
    expect(byName["file-read"]).toMatchObject({ status: "callable", reason: "" });
    expect(byName["recall"]).toMatchObject({ status: "listed" });
    expect(byName["shell-execute"]).toMatchObject({ status: "hidden", reason: "hidden: classification-pruned (not required/relevant/allowed/meta)" });
    expect(byName["shell-execute"]?.reasonText).toContain("not required or relevant");
    expect(view?.counts).toEqual({ callable: 2, listed: 1, hidden: 2 });
  });

  test("the latest iteration's surface wins, and the number of resolutions is kept", () => {
    const later = resolved(3, { visible: ["shell-execute"], callable: ["shell-execute"], reasons: [] });
    const view = foldToolSurface([later, resolved(1), resolved(2)]);
    expect(view?.iteration).toBe(3);
    expect(view?.resolutions).toBe(3);
    expect(view?.rows.map((r) => r.name)).toEqual(["shell-execute"]);
  });

  test("ignores a payload without lists instead of throwing", () => {
    const view = foldToolSurface([{ type: "ToolSurfaceResolvedEmitted", payload: { iteration: 1 }, ts: 1 }]);
    expect(view?.rows).toEqual([]);
  });
});

describe("toolSurfaceReasonText", () => {
  test("puts known reason codes in plain words and keeps an unknown reason as recorded", () => {
    expect(toolSurfaceReasonText("hidden: forbidden-by-contract (declared deny-list)")).toContain("contract");
    expect(toolSurfaceReasonText("hidden: withheld by plan posture")).toContain("plan posture");
    expect(toolSurfaceReasonText("hidden: listed in the tool index (x; a call by name ships its full schema next turn)")).toContain("tool index");
    expect(toolSurfaceReasonText("hidden: something new")).toBe("hidden: something new");
    expect(toolSurfaceReasonText("")).toBe("");
  });
});

describe("filterToolSurface", () => {
  test("matches a tool name or its reason, ignoring case and blank queries", () => {
    const rows = foldToolSurface([resolved(1)])?.rows ?? [];
    expect(filterToolSurface(rows, "  ")).toHaveLength(rows.length);
    expect(filterToolSurface(rows, "SHELL").map((r) => r.name)).toEqual(["shell-execute"]);
    expect(filterToolSurface(rows, "overflow").map((r) => r.name)).toEqual(["recall"]);
    expect(filterToolSurface(rows, "zzz")).toEqual([]);
  });
});
