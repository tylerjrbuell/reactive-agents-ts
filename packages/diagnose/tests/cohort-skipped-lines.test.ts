// Run: bun test packages/diagnose/tests/cohort-skipped-lines.test.ts --timeout 15000
//
// D4 (6901db518) made the trace loader drop lines off their per-kind schema
// and count them on `Trace.skipped`. A run whose run-completed line is dropped
// still loads and reads as an incomplete trace, so cohort mode (`cause --all`,
// `attribute --all`) must say how many lines it did not see and why, or it
// silently misdiagnoses the run.
import { describe, it, expect, afterAll, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { causeCommand, renderSkippedLines } from "../src/commands/cause.js";
import { attributeCommand } from "../src/commands/attribute.js";

const tmp = mkdtempSync(join(tmpdir(), "cohort-skipped-"));
const clean = mkdtempSync(join(tmpdir(), "cohort-clean-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(clean, { recursive: true, force: true });
});

const line = (o: Record<string, unknown>): string => JSON.stringify(o);
const started = (runId: string): string => line({ kind: "run-started", runId, iter: -1, seq: 0, timestamp: 1, task: "t", model: "m", provider: "ollama", config: {} });
const completed = (runId: string, status: unknown): string =>
  line({ kind: "run-completed", runId, iter: -1, seq: 1, timestamp: 2, status, totalTokens: 0, totalCostUsd: 0, durationMs: 1 });

// Run A: its run-completed has a non-string status, so the line fails its schema.
writeFileSync(join(tmp, "A.jsonl"), [started("A"), completed("A", 7)].join("\n") + "\n");
// Run B: clean.
writeFileSync(join(tmp, "B.jsonl"), [started("B"), completed("B", "success")].join("\n") + "\n");
// A stray file holding only an unparseable line: no run, but its line still counts.
writeFileSync(join(tmp, "stray.jsonl"), "{oops\n");
writeFileSync(join(clean, "B.jsonl"), [started("B"), completed("B", "success")].join("\n") + "\n");

async function captured(fn: () => Promise<void>): Promise<string> {
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => String(c[0])).join("\n");
  } finally {
    spy.mockRestore();
  }
}

interface CohortJson {
  readonly skippedLines: { readonly total: number; readonly traces: number; readonly byReason: Record<string, number> };
  readonly runs: readonly { readonly path: string; readonly skippedLines?: Record<string, number> }[];
}

const expectedTotals = { total: 2, traces: 2, byReason: { "schema:run-completed": 1, "invalid-json": 1 } };

describe("cohort mode reports skipped trace lines", () => {
  it("cause --all --json carries totals by reason and flags the run whose file lost a line", async () => {
    const out = JSON.parse(await captured(() => causeCommand(tmp, { all: true, json: true }))) as CohortJson;
    expect(out.skippedLines).toEqual(expectedTotals);
    const byFile = Object.fromEntries(out.runs.map((r) => [r.path.slice(tmp.length + 1), r.skippedLines]));
    expect(byFile["A.jsonl"]).toEqual({ "schema:run-completed": 1 });
    expect(byFile["B.jsonl"]).toBeUndefined();
  });

  it("attribute --all --json carries the same totals and per-run flag", async () => {
    const out = JSON.parse(await captured(() => attributeCommand(tmp, { all: true, json: true }))) as CohortJson;
    expect(out.skippedLines).toEqual(expectedTotals);
    expect(out.runs.find((r) => r.path.endsWith("A.jsonl"))?.skippedLines).toEqual({ "schema:run-completed": 1 });
  });

  it("text mode names the skipped lines, and says nothing when every line loaded", async () => {
    const line2 = "  skipped   2 trace line(s) not loaded, so not in this diagnosis: schema:run-completed=1, invalid-json=1";
    expect(await captured(() => causeCommand(tmp, { all: true }))).toContain(line2);
    expect(await captured(() => attributeCommand(tmp, { all: true }))).toContain(line2);
    expect(await captured(() => causeCommand(clean, { all: true }))).not.toContain("skipped   ");
    const json = JSON.parse(await captured(() => causeCommand(clean, { all: true, json: true }))) as CohortJson;
    expect(json.skippedLines).toEqual({ total: 0, traces: 0, byReason: {} });
  });

  it("text leaves out duplicate-seq lines (copies of loaded events); --json keeps them", () => {
    expect(renderSkippedLines({ "duplicate-seq": 40 })).toBeUndefined();
    expect(renderSkippedLines({ "duplicate-seq": 40, "invalid-json": 1 })).toBe(
      "  skipped   1 trace line(s) not loaded, so not in this diagnosis: invalid-json=1",
    );
  });

  it("single-run attribute names skipped lines too", async () => {
    const out = JSON.parse(await captured(() => attributeCommand(join(tmp, "A.jsonl"), { json: true }))) as { skippedLines?: Record<string, number> };
    expect(out.skippedLines).toEqual({ "schema:run-completed": 1 });
  });
});
