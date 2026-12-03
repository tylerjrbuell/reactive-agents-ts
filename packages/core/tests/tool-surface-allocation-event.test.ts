// Tool schema allocator (2026-12-01): optional structured `allocation` on
// ToolSurfaceResolvedEmitted. Type-level pins: old producers still compile,
// new fields are typed with the allocator's exact vocabulary.
import { describe, it, expect } from "bun:test";
import type {
  AgentEvent,
  ToolAllocationReason,
  ToolAllocatorMode,
  ToolPresentation,
  ToolSurfaceAllocation,
} from "../src/index.js";

type SurfaceResolved = Extract<AgentEvent, { _tag: "ToolSurfaceResolvedEmitted" }>;

const base: SurfaceResolved = {
  _tag: "ToolSurfaceResolvedEmitted",
  taskId: "t1",
  iteration: 1,
  timestamp: 1,
  visible: ["web-search"],
  callable: ["web-search"],
  reasons: [{ tool: "web-search", reason: "required" }],
};

describe("tool surface allocation event fields", () => {
  it("an event without the allocation still type-checks (additive)", () => {
    expect(base.allocation).toBeUndefined();
  });

  it("an event carries per-tool presentation, reason, tokens and totals", () => {
    const allocation: ToolSurfaceAllocation = {
      mode: "auto",
      entries: [
        { tool: "web-search", presentation: "full", reason: "pinned", tokens: 120 },
        { tool: "file-read", presentation: "compact", reason: "ranked", tokens: 40 },
        { tool: "http-get", presentation: "index", reason: "budget", tokens: 0 },
      ],
      spent: 160,
      budget: 150,
      overrun: 10,
    };
    const e: SurfaceResolved = { ...base, allocation };
    expect(e.allocation?.entries[2]?.presentation).toBe("index");
    expect(e.allocation?.overrun).toBe(10);
  });

  it("budget is optional (all mode has none)", () => {
    const all: ToolSurfaceAllocation = { mode: "all", entries: [], spent: 0, overrun: 0 };
    expect(all.budget).toBeUndefined();
  });

  it("vocabularies match the allocator exactly", () => {
    const presentations: readonly ToolPresentation[] = ["full", "compact", "index"];
    const reasons: readonly ToolAllocationReason[] = ["pinned", "promoted", "ranked", "budget", "index", "floor", "all", "disclosed"];
    const modes: readonly ToolAllocatorMode[] = ["auto", "all", "disclosed"];
    // @ts-expect-error not a presentation
    const badPresentation: ToolPresentation = "hidden";
    // @ts-expect-error not a reason
    const badReason: ToolAllocationReason = "relevant";
    expect([presentations.length, reasons.length, modes.length]).toEqual([3, 8, 3]);
    expect<readonly string[]>([badPresentation, badReason]).toEqual(["hidden", "relevant"]);
  });
});
