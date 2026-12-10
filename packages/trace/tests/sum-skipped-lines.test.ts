// Run: bun test packages/trace/tests/sum-skipped-lines.test.ts --timeout 15000
//
// Cohort readers (`rax-diagnose cause --all`, `attribute --all`) diagnose many
// traces at once; `sumSkippedLines` folds each trace's `skipped` counts so they
// can say how many lines they did not see, in how many traces, and why.
import { describe, expect, it } from "bun:test";
import { parseTrace, sumSkippedLines } from "../src/index.js";

const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const started = line({ kind: "run-started", runId: "A", iter: -1, seq: 0, timestamp: 1, task: "t", model: "m", provider: "ollama", config: {} });

describe("sumSkippedLines", () => {
  it("sums skipped lines by reason and counts the traces that had any", () => {
    const clean = parseTrace(started);
    const bad = parseTrace([started, "{oops", line({ kind: "run-completed", runId: "A", iter: -1, seq: 1, timestamp: 2, status: 7 })].join("\n"));
    const json = parseTrace([started, "nope"].join("\n"));
    expect(sumSkippedLines([clean.skipped, bad.skipped, json.skipped, undefined])).toEqual({
      total: 3,
      traces: 2,
      byReason: { "invalid-json": 2, "schema:run-completed": 1 },
    });
  });

  it("is all zero for no traces", () => {
    expect(sumSkippedLines([])).toEqual({ total: 0, traces: 0, byReason: {} });
  });
});
