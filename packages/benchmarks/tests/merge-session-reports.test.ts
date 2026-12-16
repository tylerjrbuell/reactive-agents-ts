// Run: bun test packages/benchmarks/tests/merge-session-reports.test.ts
//
// Chunked sessions (one `--output` per foreground chunk) must merge into one
// report that the lift gate reads exactly as it would read one long run. Pins:
// cells concatenate, models union (the gate's token-free rule reads them),
// mixed sessions / SHAs / duplicate cells are refused, and the gate's verdict
// on the merged report equals its verdict on the same cells written at once.

import { describe, expect, it } from "bun:test"
import { aggregateRuns } from "../src/aggregate.js"
import { mergeSessionReports, parseMergeArgs, type SessionReportChunk } from "../src/merge-session-reports.js"
import { evaluateLiftGate } from "../src/gate/gate.js"
import { gateOptionsFor } from "../src/gate/options.js"
import { DEFAULT_LIFT_POLICY } from "../src/gate/types.js"
import type { HarnessVariant, RunScore, TaskVariantReport } from "../src/types.js"

const variant = (id: string): HarnessVariant => ({ type: "internal", id, label: id, config: {} })

const runs = (solved: readonly number[], billed: number): RunScore[] =>
  solved.map((s, i) => ({
    runIndex: i,
    dimensions: [{ dimension: "accuracy", score: s }],
    tokensUsed: billed,
    billedTokens: billed,
    durationMs: 10,
    status: "pass",
    output: "",
  }))

const cell = (task: string, model: string, arm: string, solved: readonly number[], billed = 1000): TaskVariantReport =>
  aggregateRuns(task, model, variant(arm), runs(solved, billed))

const chunk = (
  cells: readonly TaskVariantReport[],
  models: SessionReportChunk["models"],
  over: Partial<Pick<SessionReportChunk, "sessionId" | "gitSha" | "inconclusiveCells" | "provenance">> = {},
): SessionReportChunk => ({
  generatedAt: "2026-12-15T00:00:00.000Z",
  runs: [],
  sessionId: over.sessionId ?? "resource-meter-ablation",
  sessionVersion: "1.0.0",
  gitSha: over.gitSha ?? "abc123",
  taskReports: cells,
  reproducibility: { judgeModelSha: "n/a", judgeCodeSha: "n/a", runId: "r1", replayCommand: "" },
  ...(models !== undefined ? { models } : {}),
  ...(over.inconclusiveCells !== undefined ? { inconclusiveCells: over.inconclusiveCells } : {}),
  ...(over.provenance !== undefined ? { provenance: over.provenance } : {}),
})

const QWEN = { id: "qwen3-4b", provider: "ollama" }
const HAIKU = { id: "haiku-5-5", provider: "anthropic" }

const CELLS = [
  cell("t1", "qwen3-4b", "off", [0, 1, 0]),
  cell("t1", "qwen3-4b", "on", [1, 1, 0]),
  cell("t1", "haiku-5-5", "off", [1, 0, 1], 2000),
  cell("t1", "haiku-5-5", "on", [1, 1, 1], 2100),
]

describe("mergeSessionReports", () => {
  it("concatenates cells from disjoint chunks and unions models", () => {
    const merged = mergeSessionReports([
      chunk(CELLS.slice(0, 2), [QWEN], { provenance: { chunk: 1 } }),
      chunk(CELLS.slice(2), [HAIKU], { provenance: { chunk: 2 } }),
    ])
    if (!merged.ok) throw new Error(merged.error)
    expect(merged.report.taskReports).toHaveLength(4)
    expect(merged.report.models).toEqual([QWEN, HAIKU])
    expect(merged.report.chunkProvenance).toEqual([{ chunk: 1 }, { chunk: 2 }])
    expect("provenance" in merged.report).toBe(false)
    expect(merged.report.partialMeasurement).toBe(false)
    expect(merged.report.passKByVariant?.map((p) => p.variantId).sort()).toEqual(["off", "on"])
  })

  it("the gate reads the merged report exactly as one unchunked report", () => {
    const whole = chunk(CELLS, [QWEN, HAIKU])
    const merged = mergeSessionReports([chunk(CELLS.slice(0, 2), [QWEN]), chunk(CELLS.slice(2), [HAIKU])])
    if (!merged.ok) throw new Error(merged.error)
    const opts = (r: SessionReportChunk) => gateOptionsFor(r.models ?? [])
    expect(evaluateLiftGate(merged.report, "off", "on", DEFAULT_LIFT_POLICY, opts(merged.report))).toEqual(
      evaluateLiftGate(whole, "off", "on", DEFAULT_LIFT_POLICY, opts(whole)),
    )
  })

  it("keeps the ollama tier token-free after a merge (models survive)", () => {
    const merged = mergeSessionReports([chunk(CELLS.slice(0, 2), [QWEN]), chunk(CELLS.slice(2), [HAIKU])])
    if (!merged.ok) throw new Error(merged.error)
    const options = gateOptionsFor(merged.report.models ?? [])
    expect(options.isTokenFreeTier?.("qwen3-4b")).toBe(true)
    expect(options.isTokenFreeTier?.("haiku-5-5")).toBe(false)
  })

  it("carries inconclusive cells and marks the merge PARTIAL", () => {
    const merged = mergeSessionReports([
      chunk(CELLS.slice(0, 2), [QWEN]),
      chunk([], [HAIKU], {
        inconclusiveCells: [{ taskId: "t1", modelVariantId: "haiku-5-5", variantId: "on", reason: "execution-timeout" }],
      }),
    ])
    if (!merged.ok) throw new Error(merged.error)
    expect(merged.report.partialMeasurement).toBe(true)
    expect(merged.report.inconclusiveCells).toHaveLength(1)
  })

  it("refuses chunks from different sessions", () => {
    const merged = mergeSessionReports([chunk(CELLS.slice(0, 2), [QWEN]), chunk(CELLS.slice(2), [HAIKU], { sessionId: "other" })])
    expect(merged.ok).toBe(false)
    if (!merged.ok) expect(merged.error).toContain("different sessions")
  })

  it("refuses chunks from different git SHAs", () => {
    const merged = mergeSessionReports([chunk(CELLS.slice(0, 2), [QWEN]), chunk(CELLS.slice(2), [HAIKU], { gitSha: "def456" })])
    expect(merged.ok).toBe(false)
    if (!merged.ok) expect(merged.error).toContain("different git SHAs")
  })

  it("refuses a cell that appears in two chunks (split runs would repeat run index 0)", () => {
    const merged = mergeSessionReports([chunk(CELLS.slice(0, 2), [QWEN]), chunk(CELLS.slice(1, 3), [QWEN, HAIKU])])
    expect(merged.ok).toBe(false)
    if (!merged.ok) expect(merged.error).toContain("t1 / qwen3-4b / on")
  })

  it("refuses an empty input list", () => {
    expect(mergeSessionReports([]).ok).toBe(false)
  })
})

describe("parseMergeArgs", () => {
  it("reads --out and the chunk paths in order", () => {
    expect(parseMergeArgs(["a.json", "--out", "m.json", "b.json"])).toEqual({ out: "m.json", inputs: ["a.json", "b.json"] })
  })

  it("leaves out absent when --out is missing", () => {
    expect(parseMergeArgs(["a.json"])).toEqual({ inputs: ["a.json"] })
  })
})
