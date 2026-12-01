// Run: bun test packages/trace/tests/run-paused.test.ts --timeout 15000
//
// A run paused at an approval or input gate writes `run-paused` (core
// `RunPaused`, 4fbc5baf4). The cause rule reads the typed event; the older
// inference from a `terminal_decision` with authority `pause` stays the
// fallback for traces recorded before the event existed
// (cause-cortex-unattributed.test.ts pins that path).

import { describe, it, expect } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { analyzeCause, attributeFailure, isTraceEvent, parseTrace, runSegments, toTraceEvent } from "../src/index.js";
import type { Trace } from "../src/index.js";

const RUN = "run-paused-1";
const base = (seq: number, iter = -1) => ({ runId: RUN, timestamp: 1_000 + seq, iter, seq });
const started = (seq: number) => ({ ...base(seq), kind: "run-started", task: "t", model: "m", provider: "p", config: {} });
const llm = (seq: number) => ({
  ...base(seq, 0), kind: "llm-exchange", provider: "p", model: "m", requestKind: "complete",
  messages: [], toolSchemaNames: [], response: { content: "x" },
});
const paused = (seq: number, gate: "approval" | "interaction") => ({
  ...base(seq), kind: "run-paused", gate, iteration: 2, durationMs: 50,
  ...(gate === "approval" ? { toolName: "file-write" } : { interactionKind: "form" }),
});
const completed = (seq: number) => ({
  ...base(seq), kind: "run-completed", status: "success", output: "done", totalTokens: 10, totalCostUsd: 0, durationMs: 9,
});
const trace = (events: readonly object[]): Trace => parseTrace(events.map((e) => JSON.stringify(e)).join("\n"));

describe("run-paused is the typed pause terminal", () => {
  it("normalizes core RunPaused to run-paused with gate, tool, iteration and correlation", () => {
    const raw = {
      _tag: "RunPaused", taskId: RUN, agentId: "a", gate: "approval", toolName: "file-write",
      iteration: 3, durationMs: 120, timestamp: 5_000, rootRunId: "root", parentRunId: "parent", depth: 1,
    } as AgentEvent;
    const ev = toTraceEvent(raw, 7);
    expect(ev).toMatchObject({
      kind: "run-paused", runId: RUN, rootRunId: "root", parentRunId: "parent", depth: 1,
      timestamp: 5_000, seq: 7, gate: "approval", toolName: "file-write", iteration: 3, durationMs: 120,
    });
    expect(isTraceEvent(ev)).toBe(true);
  });

  for (const gate of ["approval", "interaction"] as const) {
    it(`gate=${gate}: cause paused/awaiting-${gate}, decisive, attribution not-failed`, () => {
      const t = trace([started(1), llm(2), paused(3, gate)]);
      const c = analyzeCause(t);
      expect(c).toMatchObject({ cause: "paused", subCause: `awaiting-${gate}`, confidence: "decisive" });
      expect(c.evidence[0]?.eventKind).toBe("run-paused");
      expect(attributeFailure(t)).toMatchObject({ verdict: "not-failed", reason: "not-failed" });
    });
  }

  it("closes its segment: a resumed run is the next segment and the file reads by its own end", () => {
    const t = trace([started(1), llm(2), paused(3, "approval"), started(4), llm(5), completed(6)]);
    const segs = runSegments(t);
    expect(segs).toHaveLength(2);
    expect(segs[0]!.events.at(-1)?.kind).toBe("run-paused");
    expect(analyzeCause(segs[0]!)).toMatchObject({ cause: "paused", subCause: "awaiting-approval" });
    expect(analyzeCause(t).cause).not.toBe("paused");
  });

  it("red-on-cut: without run-paused (and no pause terminal_decision) the run is incomplete-trace", () => {
    const t = trace([started(1), llm(2)]);
    expect(analyzeCause(t).cause).toBe("incomplete-trace");
  });
});
