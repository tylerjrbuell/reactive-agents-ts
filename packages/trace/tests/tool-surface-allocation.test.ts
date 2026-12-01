// Run: bun test packages/trace/tests/tool-surface-allocation.test.ts --timeout 15000
/**
 * Tool schema allocator record on `tool-surface-resolved` (2026-12-01).
 *
 * The field is additive optional: traces recorded before it still load and
 * read `undefined`; `toTraceEvent` carries a well-formed allocation verbatim
 * and drops a malformed one so no reader sees it.
 */
import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { isTraceEvent, type ToolSurfaceResolvedEvent, type TraceEvent } from "../src/events.js";
import { toTraceEvent } from "../src/normalize.js";
import { parseTrace } from "../src/replay.js";
import { isToolSurfaceAllocation, surfaceAllocation, type ToolSurfaceAllocation } from "../src/index.js";

const OLD_SURFACE = {
  runId: "run-1",
  timestamp: 1000,
  iter: 2,
  seq: 7,
  kind: "tool-surface-resolved",
  visible: ["web-search", "final-answer"],
  callable: ["web-search", "final-answer"],
  reasons: [{ tool: "web-search", reason: "visible: required" }],
} as const;

const allocation: ToolSurfaceAllocation = {
  mode: "auto",
  entries: [
    { tool: "web-search", presentation: "full", reason: "pinned", tokens: 420 },
    { tool: "file-read", presentation: "compact", reason: "ranked", tokens: 90 },
    { tool: "http-get", presentation: "index", reason: "budget", tokens: 0 },
  ],
  spent: 510,
  budget: 600,
  overrun: 0,
};

const bus = (extra: Record<string, unknown>): AgentEvent =>
  ({
    _tag: "ToolSurfaceResolvedEmitted",
    taskId: "run-1",
    timestamp: 1000,
    iteration: 2,
    visible: ["web-search"],
    callable: ["web-search"],
    reasons: [{ tool: "web-search", reason: "visible: required" }],
    ...extra,
  }) as AgentEvent;

const asSurface = (e: TraceEvent | null): ToolSurfaceResolvedEvent => {
  if (e === null || e.kind !== "tool-surface-resolved") throw new Error("expected tool-surface-resolved");
  return e;
};

describe("tool-surface-resolved allocation back-compat", () => {
  it("a surface event recorded before the field existed still parses and reads undefined", () => {
    const trace = parseTrace(JSON.stringify(OLD_SURFACE));
    expect(trace.events).toHaveLength(1);
    const ev = asSurface(trace.events[0] ?? null);
    expect(surfaceAllocation(ev)).toBeUndefined();
    expect(ev.visible).toEqual(["web-search", "final-answer"]);
  }, 15000);

  it("a surface event carrying an allocation passes isTraceEvent", () => {
    expect(isTraceEvent({ ...OLD_SURFACE, allocation })).toBe(true);
  }, 15000);
});

describe("toTraceEvent allocation mapping", () => {
  it("absent allocation stays absent", () => {
    const ev = asSurface(toTraceEvent(bus({}), 7));
    expect("allocation" in ev).toBe(false);
    expect(surfaceAllocation(ev)).toBeUndefined();
  }, 15000);

  it("carries a well-formed allocation verbatim", () => {
    const ev = asSurface(toTraceEvent(bus({ allocation }), 7));
    expect(surfaceAllocation(ev)).toEqual(allocation);
  }, 15000);

  it("carries an all-mode allocation without a budget", () => {
    const all: ToolSurfaceAllocation = {
      mode: "all",
      entries: [{ tool: "web-search", presentation: "full", reason: "all", tokens: 420 }],
      spent: 420,
      overrun: 0,
    };
    const ev = asSurface(toTraceEvent(bus({ allocation: all }), 7));
    expect(surfaceAllocation(ev)).toEqual(all);
  }, 15000);

  it("drops malformed allocations instead of passing them to readers", () => {
    const entry = allocation.entries[0];
    const bad: readonly unknown[] = [
      null,
      "auto",
      [],
      { ...allocation, mode: "greedy" },
      { ...allocation, entries: "web-search" },
      { ...allocation, entries: [{ ...entry, presentation: "hidden" }] },
      { ...allocation, entries: [{ ...entry, reason: "guess" }] },
      { ...allocation, entries: [{ ...entry, tool: "" }] },
      { ...allocation, entries: [{ ...entry, tokens: -1 }] },
      { ...allocation, entries: [{ ...entry, tokens: Number.NaN }] },
      { ...allocation, spent: "510" },
      { ...allocation, overrun: undefined },
      { ...allocation, budget: "600" },
    ];
    for (const value of bad) {
      expect(isToolSurfaceAllocation(value)).toBe(false);
      const ev = asSurface(toTraceEvent(bus({ allocation: value }), 7));
      expect("allocation" in ev).toBe(false);
    }
  }, 15000);
});
