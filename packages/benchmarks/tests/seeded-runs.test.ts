// Run: bun test packages/benchmarks/tests/seeded-runs.test.ts --timeout 15000
//
// Seeded paired runs (`--seed <base>`, src/seed.ts). Zero-token: a probe runner
// stands in for the model arm and records what each run was dispatched with.
//
// Pinned:
// - run i of every arm decodes with seed base+i (LLM_DEFAULT_SEED, plus the
//   RA_BENCH_SEED trace echo) and sees the same pinned work dir;
// - repeats get different seeds (a single fixed seed would make k repeats one run);
// - each run records seed / workDir / promptDate; H3 cells carry them through;
// - no --seed: no seed env, pid-scoped random work dir, no seed fields.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runSession } from "../src/runner.js"
import { COMPETITOR_RUNNERS, type CompetitorRunner } from "../src/competitors/index.js"
import { plainLoopOptions, PLAIN_LOOP_OPTIONS } from "../src/competitors/ollama-plain-loop.js"
import { LLM_SEED_ENV, RA_SEED_ENV, envSeed, parseSeedArg, seedForRun, seededWorkDirPath, withRunSeed } from "../src/seed.js"
import { runH3, seedMismatch, type H3Results } from "../src/h3/run-h3.js"
import type { BenchmarkSession, BenchmarkTask, CompetitorVariant, SessionReport } from "../src/types.js"

const probeTask: BenchmarkTask = {
  id: "seed-probe-task", tier: "trivial", name: "seed probe", prompt: "Say hi.",
  successCriteria: { type: "regex", pattern: "hi" },
}

interface Seen { readonly variant: string; readonly llmSeed: string | undefined; readonly raSeed: string | undefined; readonly tmpDir: string }

const seen: Seen[] = []
const realPlainLoop = COMPETITOR_RUNNERS["plain-loop"]!
afterAll(() => { COMPETITOR_RUNNERS["plain-loop"] = realPlainLoop })

const arm = (id: string): CompetitorVariant => ({ type: "competitor", id, label: id, framework: "plain-loop" })

/**
 * Two arms, `runs` repeats. One probe runner stands in for both arms and calls
 * no model: it records the env and work dir each run got. runSession runs a
 * variant's repeats back to back, so the first `runs` calls are arm-a.
 */
async function runPaired(runs: number, seed?: number): Promise<SessionReport> {
  seen.length = 0
  const probe: CompetitorRunner = {
    id: "seed-probe", label: "seed probe", framework: "plain-loop", pinnedVersion: "0",
    run: async (_task, _model, tmpDir) => {
      seen.push({ variant: seen.length < runs ? "arm-a" : "arm-b", llmSeed: process.env[LLM_SEED_ENV], raSeed: process.env[RA_SEED_ENV], tmpDir })
      return { output: "hi", tokensUsed: 1, durationMs: 1, iterations: 1, status: "pass" }
    },
  }
  COMPETITOR_RUNNERS["plain-loop"] = probe
  const session: BenchmarkSession = {
    id: "seeded-runs", name: "seeded runs", version: "1", taskIds: [probeTask.id], tasks: [probeTask],
    models: [{ id: "test", provider: "test", model: "test", contextTier: "standard" }],
    harnessVariants: [arm("arm-a"), arm("arm-b")],
    runs, concurrency: 1, timeoutMs: 5_000, logLevel: "silent",
    ...(seed !== undefined ? { seed } : {}),
  }
  return runSession(session)
}

const savedEnv = { llm: process.env[LLM_SEED_ENV], ra: process.env[RA_SEED_ENV] }
beforeEach(() => { delete process.env[LLM_SEED_ENV]; delete process.env[RA_SEED_ENV] })
afterEach(() => {
  if (savedEnv.llm === undefined) delete process.env[LLM_SEED_ENV]; else process.env[LLM_SEED_ENV] = savedEnv.llm
  if (savedEnv.ra === undefined) delete process.env[RA_SEED_ENV]; else process.env[RA_SEED_ENV] = savedEnv.ra
})

describe("seed helpers", () => {
  it("seed for run i is base+i; no base is unseeded", () => {
    expect([0, 1, 2].map((i) => seedForRun(100, i))).toEqual([100, 101, 102])
    expect(seedForRun(undefined, 3)).toBeUndefined()
  })

  it("parseSeedArg accepts a non-negative integer and rejects the rest", () => {
    expect(parseSeedArg(undefined)).toEqual({ ok: true, seed: undefined })
    expect(parseSeedArg("42", 5)).toEqual({ ok: true, seed: 42 })
    for (const bad of ["", "x", "-1", "1.5", "2147483647"]) expect(parseSeedArg(bad, 5).ok).toBe(false)
  })

  it("withRunSeed sets both env vars for the call and restores them, also on failure", async () => {
    process.env[LLM_SEED_ENV] = "7"
    expect(await withRunSeed(9, async () => [process.env[LLM_SEED_ENV], process.env[RA_SEED_ENV]])).toEqual(["9", "9"])
    expect(process.env[LLM_SEED_ENV]).toBe("7")
    expect(process.env[RA_SEED_ENV]).toBeUndefined()
    await expect(withRunSeed(3, async () => { throw new Error("boom") })).rejects.toThrow("boom")
    expect(process.env[LLM_SEED_ENV]).toBe("7")
    expect(await withRunSeed(undefined, async () => process.env[RA_SEED_ENV])).toBeUndefined()
  })

  it("the plain-loop baseline sends the run's seed; unseeded it sends none", () => {
    expect(plainLoopOptions({})).toEqual({ ...PLAIN_LOOP_OPTIONS })
    expect(plainLoopOptions({ [LLM_SEED_ENV]: "11" })).toEqual({ ...PLAIN_LOOP_OPTIONS, seed: 11 })
    expect(envSeed({ [LLM_SEED_ENV]: "nope" })).toBeUndefined()
  })
})

describe("runSession seeded paired runs", () => {
  it("run i of both arms gets seed base+i and the same pinned work dir", async () => {
    const report = await runPaired(3, 100)
    const a = seen.filter((s) => s.variant === "arm-a")
    const b = seen.filter((s) => s.variant === "arm-b")
    expect(a.map((s) => s.llmSeed)).toEqual(["100", "101", "102"])
    expect(b.map((s) => s.llmSeed)).toEqual(["100", "101", "102"])
    expect(a.map((s) => s.raSeed)).toEqual(["100", "101", "102"])
    expect(b.map((s) => s.tmpDir)).toEqual(a.map((s) => s.tmpDir))
    expect(a[0]!.tmpDir).toBe(seededWorkDirPath(tmpdir(), 100, probeTask.id))
    expect(new Set(a.map((s) => s.tmpDir)).size).toBe(3)
    // Recorded per run, and the work dir is cleaned up after.
    for (const tr of report.taskReports ?? []) {
      expect(tr.runs.map((r) => r.seed)).toEqual([100, 101, 102])
      expect(tr.runs.map((r) => r.workDir)).toEqual(a.map((s) => s.tmpDir))
      for (const r of tr.runs) expect(r.promptDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
    for (const s of a) expect(existsSync(s.tmpDir)).toBe(false)
    expect(report.reproducibility.replayCommand).toContain("--seed 100")
    expect(process.env[LLM_SEED_ENV]).toBeUndefined()
  }, 30_000)

  it("without a seed: no seed env, a random pid-scoped work dir, no seed fields", async () => {
    const report = await runPaired(2)
    expect(seen.map((s) => s.llmSeed)).toEqual([undefined, undefined, undefined, undefined])
    expect(seen.map((s) => s.raSeed)).toEqual([undefined, undefined, undefined, undefined])
    for (const s of seen) {
      expect(s.tmpDir.startsWith(tmpdir())).toBe(true)
      expect(s.tmpDir).toContain(`ra-bench-${process.pid}-`)
    }
    expect(new Set(seen.map((s) => s.tmpDir)).size).toBe(4)
    for (const tr of report.taskReports ?? []) for (const r of tr.runs) {
      expect(r.seed).toBeUndefined()
      expect(r.workDir).toBeUndefined()
      expect(r.promptDate).toBeUndefined()
    }
    expect(report.reproducibility.replayCommand).not.toContain("--seed")
  }, 30_000)
})

describe("run-h3 --seed", () => {
  it("a results file never mixes seed bases or seeded/unseeded cells", () => {
    const cells = [{ cellId: "c" }]
    expect(seedMismatch({ cells: [] }, 5)).toBeNull()
    expect(seedMismatch({ cells, seedBase: 5 }, 5)).toBeNull()
    expect(seedMismatch({ cells }, undefined)).toBeNull()
    expect(seedMismatch({ cells, seedBase: 5 }, 6)).toMatch(/--seed 5.*--seed 6/)
    expect(seedMismatch({ cells }, 5)).toMatch(/unseeded/)
    expect(seedMismatch({ cells, seedBase: 5 }, undefined)).toMatch(/unseeded/)
  })

  it("cell run r asks runSession for seed base+r and records it per cell", async () => {
    const dir = mkdtempSync(join(tmpdir(), "h3-seed-"))
    const asked: Array<{ task: string; seed: number | undefined }> = []
    const fake: typeof runSession = async (session) => {
      asked.push({ task: session.taskIds?.[0] ?? "", seed: session.seed })
      return {
        generatedAt: "", runs: [], sessionId: "h3", sessionVersion: "1", gitSha: "x",
        reproducibility: { judgeModelSha: "", judgeCodeSha: "", runId: "", replayCommand: "" },
        taskReports: [{
          taskId: session.taskIds?.[0] ?? "", modelVariantId: "m", variantId: "v", variantLabel: "v",
          meanScores: [], variance: 0, meanTokens: 0, meanBilledTokens: 0, meanCacheReadTokens: 0, meanDurationMs: 0, passRate: 1, solveRate: 1,
          runs: [{ runIndex: 0, dimensions: [], tokensUsed: 1, durationMs: 1, status: "pass", output: "", seed: session.seed, workDir: "/w", promptDate: "2026-12-01" }],
        }],
      }
    }
    try {
      const out = join(dir, "r.json")
      const opts = { out, traceRoot: join(dir, "t"), tiers: ["qwen3:4b"], k: 2, budgetSec: 10_000, cellTimeoutSec: 1, allowContention: true, taskFilter: ["h3-exact-value"], seed: 40 }
      const r = await runH3(opts, { runSession: fake })
      expect(r.error).toBeUndefined()
      expect(asked).toEqual([{ task: "h3-exact-value", seed: 40 }, { task: "h3-exact-value", seed: 41 }])
      const results = JSON.parse(await Bun.file(out).text()) as H3Results
      expect(results.seedBase).toBe(40)
      expect(results.cells.map((c) => [c.run, c.seed, c.workDir, c.promptDate])).toEqual([[0, 40, "/w", "2026-12-01"], [1, 41, "/w", "2026-12-01"]])
      // Resuming the file under another seed base is refused before any cell runs.
      expect((await runH3({ ...opts, seed: 7, k: 3 }, { runSession: fake })).error).toMatch(/use a new --out/)
      expect(asked.length).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
