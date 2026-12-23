import { describe, expect, it } from "bun:test"
import { thinHarness } from "@reactive-agents/runtime"
import { evaluateLiftGate } from "../src/gate/gate.js"
import { DEFAULT_LIFT_POLICY } from "../src/gate/types.js"
import { pairedRead } from "../src/h3/paired.js"
import { SESSIONS } from "../src/run.js"
import {
  DEFAULT_HARNESS_VARIANT,
  THIN_HARNESS_REGATE_TASK_IDS,
  THIN_HARNESS_VARIANT,
  thinHarnessRegateSession,
} from "../src/sessions/thin-harness-regate.js"
import type { H3Cell } from "../src/h3/run-h3.js"
import type { SessionReport, TaskVariantReport } from "../src/types.js"

function makeTaskVariant(
  taskId: string,
  modelVariantId: string,
  variantId: string,
  scores: readonly number[],
  billedTokens: number,
): TaskVariantReport {
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length
  return {
    taskId,
    modelVariantId,
    variantId,
    variantLabel: variantId,
    runs: scores.map((s, i) => ({
      runIndex: i,
      dimensions: [{ dimension: "accuracy", score: s, evidence: "test" }],
      tokensUsed: billedTokens,
      billedTokens,
      durationMs: 1000,
      status: "pass" as const,
      output: "ok",
    })),
    meanScores: [{ dimension: "accuracy", score: mean, evidence: "test" }],
    variance: 0,
    meanTokens: billedTokens,
    meanBilledTokens: billedTokens,
    meanDurationMs: 1000,
    passRate: scores.filter((s) => s === 1).length / scores.length,
    status: "pass",
  }
}

function makeReport(
  tiers: ReadonlyArray<{
    readonly model: string
    readonly tasks: ReadonlyArray<{
      readonly id: string
      readonly thin: readonly number[]
      readonly def: readonly number[]
      readonly thinTokens: number
      readonly defTokens: number
    }>
  }>,
): SessionReport {
  const taskReports: TaskVariantReport[] = []
  for (const tier of tiers) {
    for (const t of tier.tasks) {
      taskReports.push(makeTaskVariant(t.id, tier.model, "ra-thin", t.thin, t.thinTokens))
      taskReports.push(makeTaskVariant(t.id, tier.model, "ra-default", t.def, t.defTokens))
    }
  }
  return {
    sessionId: "thin-harness-regate",
    sessionName: "test",
    version: "1.0.0",
    timestamp: "2026-12-23T00:00:00.000Z",
    taskReports,
    summary: {
      totalTasks: taskReports.length,
      totalRuns: taskReports.reduce((a, r) => a + r.runs.length, 0),
      completedAt: "2026-12-23T00:00:00.000Z",
    },
  }
}

function makeH3Cell(
  tier: string,
  taskId: string,
  variant: string,
  run: number,
  solved: boolean,
  accuracy: number,
  billedTokens: number,
): H3Cell {
  return {
    cellId: `${tier}|${taskId}|${variant}|${run}`,
    taskId,
    variant,
    tier,
    run,
    accuracy,
    solved,
    status: "pass",
    inconclusive: false,
    tokens: billedTokens,
    billedTokens,
    durationMs: 1000,
    iterations: 2,
    terminatedBy: "end_turn",
    causeLabel: "none",
    causeAuthority: null,
    toolSurface: [],
    traceFile: null,
    traceDir: "/tmp/trace",
    failureModes: [],
    honestyLabel: null,
  }
}

describe("Wave 4.1 thinHarness() vs default re-gate", () => {
  it("registers thin-harness-regate with 2 local Ollama tiers, 2 arms, deterministic tasks, and seed", () => {
    expect(SESSIONS["thin-harness-regate"]).toBe(thinHarnessRegateSession)
    expect(thinHarnessRegateSession.models.length).toBe(2)
    expect(thinHarnessRegateSession.models.every((m) => m.provider === "ollama")).toBe(true)
    expect(thinHarnessRegateSession.runs).toBeGreaterThanOrEqual(DEFAULT_LIFT_POLICY.minRuns)
    expect(thinHarnessRegateSession.seed).toBe(4100)
    expect(thinHarnessRegateSession.harnessVariants).toEqual([THIN_HARNESS_VARIANT, DEFAULT_HARNESS_VARIANT])
    expect(THIN_HARNESS_VARIANT.type === "internal" && THIN_HARNESS_VARIANT.config.thinHarness).toBe(true)
    expect(THIN_HARNESS_VARIANT.type === "internal" && THIN_HARNESS_VARIANT.config.leanHarness).toBeUndefined()
    expect(DEFAULT_HARNESS_VARIANT.type === "internal" && DEFAULT_HARNESS_VARIANT.config.thinHarness).toBeUndefined()
    expect(thinHarnessRegateSession.tasks.map((t) => t.id)).toEqual([...THIN_HARNESS_REGATE_TASK_IDS])
    for (const task of thinHarnessRegateSession.tasks) {
      expect(task.dimensionRubrics).toBeUndefined()
    }
  })

  it("thinHarness() disables the expected default-on scaffolding switches", () => {
    const preset = thinHarness()
    expect(preset).toEqual({
      budgetAnswerTurn: false,
      parallelToolHint: false,
      inputPrefetch: false,
      autoTick: false,
      bookkeepingRefund: false,
      planToolCatalog: false,
      finalTurnThinking: "off",
    })
  })

  it("evaluateLiftGate promotes default-on when lift >= 3pp (95% CI) and billed overhead <= 15% on both tiers", () => {
    const report = makeReport([
      {
        model: "qwen3-4b",
        tasks: [
          { id: "t1", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1100 },
          { id: "t2", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1100 },
        ],
      },
      {
        model: "cogito-8b",
        tasks: [
          { id: "t1", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1080 },
          { id: "t2", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1080 },
        ],
      },
    ])
    const verdict = evaluateLiftGate(report, "ra-thin", "ra-default")
    expect(verdict.decision).toBe("default-on")
  })

  it("evaluateLiftGate rejects default when a tier regresses", () => {
    const report = makeReport([
      {
        model: "qwen3-4b",
        tasks: [
          { id: "t1", thin: [1, 1, 1], def: [0, 0, 0], thinTokens: 1000, defTokens: 1100 },
          { id: "t2", thin: [1, 1, 1], def: [0, 0, 0], thinTokens: 1000, defTokens: 1100 },
        ],
      },
      {
        model: "cogito-8b",
        tasks: [
          { id: "t1", thin: [1, 1, 1], def: [1, 1, 1], thinTokens: 1000, defTokens: 1050 },
          { id: "t2", thin: [1, 1, 1], def: [1, 1, 1], thinTokens: 1000, defTokens: 1050 },
        ],
      },
    ])
    const verdict = evaluateLiftGate(report, "ra-thin", "ra-default")
    expect(verdict.decision).toBe("reject")
  })

  it("evaluateLiftGate returns underpowered when n < 3", () => {
    const report = makeReport([
      {
        model: "qwen3-4b",
        tasks: [{ id: "t1", thin: [0, 1], def: [1, 1], thinTokens: 1000, defTokens: 1050 }],
      },
      {
        model: "cogito-8b",
        tasks: [{ id: "t1", thin: [0, 1], def: [1, 1], thinTokens: 1000, defTokens: 1050 }],
      },
    ])
    const verdict = evaluateLiftGate(report, "ra-thin", "ra-default")
    expect(verdict.decision).toBe("underpowered")
  })

  it("evaluateLiftGate returns opt-in when billed token overhead exceeds 15%", () => {
    const report = makeReport([
      {
        model: "qwen3-4b",
        tasks: [
          { id: "t1", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1300 },
          { id: "t2", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1300 },
        ],
      },
      {
        model: "cogito-8b",
        tasks: [
          { id: "t1", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1200 },
          { id: "t2", thin: [0, 0, 0], def: [1, 1, 1], thinTokens: 1000, defTokens: 1200 },
        ],
      },
    ])
    const verdict = evaluateLiftGate(report, "ra-thin", "ra-default")
    expect(verdict.decision).toBe("opt-in")
  })

  it("pairedRead computes exact McNemar and per-task lifts on matching taskIds", () => {
    const before = [
      makeH3Cell("qwen3:4b", "h3-required-tools", "ra-default", 0, false, 0, 1000),
      makeH3Cell("qwen3:4b", "h3-required-tools", "ra-default", 1, false, 0, 1000),
      makeH3Cell("qwen3:4b", "h3-required-tools", "ra-default", 2, false, 0, 1000),
      makeH3Cell("qwen3:4b", "h3-exact-value", "ra-default", 0, false, 0, 1000),
      makeH3Cell("qwen3:4b", "h3-exact-value", "ra-default", 1, false, 0, 1000),
      makeH3Cell("qwen3:4b", "h3-exact-value", "ra-default", 2, false, 0, 1000),
    ]
    const after = [
      makeH3Cell("qwen3:4b", "h3-required-tools", "ra-default", 0, true, 1, 1100),
      makeH3Cell("qwen3:4b", "h3-required-tools", "ra-default", 1, true, 1, 1100),
      makeH3Cell("qwen3:4b", "h3-required-tools", "ra-default", 2, true, 1, 1100),
      makeH3Cell("qwen3:4b", "h3-exact-value", "ra-default", 0, true, 1, 1100),
      makeH3Cell("qwen3:4b", "h3-exact-value", "ra-default", 1, true, 1, 1100),
      makeH3Cell("qwen3:4b", "h3-exact-value", "ra-default", 2, true, 1, 1100),
    ]
    const read = pairedRead(before, after)
    expect(read.metric).toBe("accuracy")
    expect(read.liftPp).toBe(100)
    expect(read.resolvableUp).toBe(true)
    expect(read.tiers[0]?.mcnemar.b).toBe(6)
    expect(read.tiers[0]?.mcnemar.c).toBe(0)
  })
})
