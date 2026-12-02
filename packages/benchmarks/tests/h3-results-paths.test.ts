// H3 results files store cell paths repo-relative (results-paths.ts). Repro
// (H3 v0.20 HEAD report, 2026-12-02): results JSON committed to the wiki
// embedded absolute /home paths for traceFile, traceDir and workDir.
import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { runSession } from "../src/runner.js"
import { runH3, type H3Results } from "../src/h3/run-h3.js"
import { readH3Results, resultsRootOf, toStoredPath } from "../src/h3/results-paths.js"

/** A fake repo: a `.git` dir at the root, results under wiki/, traces under packages/. */
const fakeRepo = (): { root: string; out: string; traceRoot: string } => {
  const root = mkdtempSync(join(tmpdir(), "h3-paths-"))
  mkdirSync(join(root, ".git"))
  return { root, out: join(root, "wiki", "run", "results.json"), traceRoot: join(root, "packages", "benchmarks", "benchmark-traces", "x") }
}

const fakeSession = (workDir: string): typeof runSession => async (session) => ({
  generatedAt: "", runs: [], sessionId: "h3", sessionVersion: "1", gitSha: "x",
  reproducibility: { judgeModelSha: "", judgeCodeSha: "", runId: "", replayCommand: "" },
  taskReports: [{
    taskId: session.taskIds?.[0] ?? "", modelVariantId: "m", variantId: "v", variantLabel: "v",
    meanScores: [], variance: 0, meanTokens: 0, meanBilledTokens: 0, meanCacheReadTokens: 0, meanDurationMs: 0, passRate: 1, solveRate: 1,
    runs: [{ runIndex: 0, dimensions: [], tokensUsed: 1, durationMs: 1, status: "pass", output: "", traceId: "T1", seed: session.seed, workDir, promptDate: "2026-12-02" }],
  }],
})

describe("H3 results: repo-relative cell paths", () => {
  it("run-h3 writes traceFile, traceDir and workDir relative to the repo root; readers and resume resolve them", async () => {
    const { root, out, traceRoot } = fakeRepo()
    try {
      const opts = { out, traceRoot, tiers: ["qwen3:4b"], k: 1, budgetSec: 10_000, cellTimeoutSec: 1, allowContention: true, taskFilter: ["h3-exact-value"], seed: 3 }
      const r = await runH3(opts, { runSession: fakeSession(join(root, ".bench-run-seed3-h3-exact-value")) })
      expect(r.error).toBeUndefined()
      const text = readFileSync(out, "utf8")
      expect(text).not.toContain(root)
      const [cell] = (JSON.parse(text) as H3Results).cells
      expect(cell?.traceDir).toBe("packages/benchmarks/benchmark-traces/x/qwen3_4b/ra-default/h3-exact-value/run0")
      expect(cell?.traceFile).toBe("packages/benchmarks/benchmark-traces/x/qwen3_4b/ra-default/h3-exact-value/run0/T1.jsonl")
      expect(cell?.workDir).toBe(".bench-run-seed3-h3-exact-value")
      // Readers get absolute paths back, wherever they run from.
      const [loaded] = readH3Results(out).cells
      expect(loaded?.traceFile).toBe(join(traceRoot, "qwen3_4b", "ra-default", "h3-exact-value", "run0", "T1.jsonl"))
      expect(loaded?.workDir).toBe(join(root, ".bench-run-seed3-h3-exact-value"))
      // Resume to k=2: the recorded cell is skipped, and rewriting the file keeps every cell relative.
      const again = await runH3({ ...opts, k: 2 }, { runSession: fakeSession(join(root, ".bench-run-seed4-h3-exact-value")) })
      expect(again.ran).toBe(1)
      const resumed = readFileSync(out, "utf8")
      expect(resumed).not.toContain(root)
      expect((JSON.parse(resumed) as H3Results).cells.map((c) => c.traceDir)).toEqual([
        "packages/benchmarks/benchmark-traces/x/qwen3_4b/ra-default/h3-exact-value/run0",
        "packages/benchmarks/benchmark-traces/x/qwen3_4b/ra-default/h3-exact-value/run1",
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("an older file with absolute paths reads unchanged; a path outside the repo stays absolute", () => {
    const { root, out } = fakeRepo()
    try {
      mkdirSync(join(root, "wiki", "run"), { recursive: true })
      const abs = "/elsewhere/traces/T.jsonl"
      writeFileSync(out, JSON.stringify({ suite: "h3", version: "1", gitSha: "x", taskHashes: {}, k: 1, cells: [{ cellId: "c", traceFile: abs, traceDir: "/elsewhere/traces" }] }))
      expect(readH3Results(out).cells[0]?.traceFile).toBe(abs)
      expect(resultsRootOf(out)).toBe(root)
      expect(toStoredPath(abs, root)).toBe(abs)
      expect(toStoredPath(join(root, "a", "b.jsonl"), root)).toBe("a/b.jsonl")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
