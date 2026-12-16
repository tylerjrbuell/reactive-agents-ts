// Run: bun test packages/benchmarks/tests/resource-meter-ablation-session.test.ts
//
// Config-shape test for the resource meter ablation (GH #329). No model call.
// Pins: two arms that differ ONLY by RA_RESOURCE_METER=1, the three tiers and
// their providers, runs >= 3, the binding cap on every task, and that the CLI's
// selection guard resolves the session's own capped tasks (run.ts used to check
// against ALL_TASKS, which has none of them).

import { describe, expect, it } from "bun:test"
import { sessionTaskPool, ALL_TASKS } from "../src/all-tasks.js"
import { assertNonEmptySelection, resolveTasks } from "../src/session.js"
import { H3_TASKS } from "../src/h3/tasks.js"
import { LH_TASKS } from "../src/h3/long-horizon-tasks.js"
import {
  RESOURCE_METER_ENV,
  RESOURCE_METER_MAX_ITERATIONS,
  RESOURCE_METER_TASK_IDS,
  resourceMeterAblationSession as session,
} from "../src/sessions/resource-meter-ablation.js"

describe("resource-meter-ablation — arms", () => {
  it("has exactly two internal arms: ra-meter-off and ra-meter-on", () => {
    expect(session.harnessVariants.map((v) => v.id)).toEqual(["ra-meter-off", "ra-meter-on"])
    for (const v of session.harnessVariants) expect(v.type).toBe("internal")
  })

  it("the arms differ only by env RA_RESOURCE_METER=1", () => {
    const [off, on] = session.harnessVariants
    if (off?.type !== "internal" || on?.type !== "internal") throw new Error("arms must be internal")
    expect(RESOURCE_METER_ENV).toBe("RA_RESOURCE_METER")
    expect(off.config.env).toBeUndefined()
    expect(on.config.env).toEqual({ RA_RESOURCE_METER: "1" })
    const { env: _env, ...onWithoutEnv } = on.config
    expect(onWithoutEnv).toEqual(off.config)
  })

  it("base config is the H3 long-horizon default arm: tools + reasoning + workspace", () => {
    const off = session.harnessVariants[0]
    if (off?.type !== "internal") throw new Error("arm must be internal")
    expect(off.config).toEqual({ tools: true, reasoning: true, workspace: true })
  })
})

describe("resource-meter-ablation — models and repeats", () => {
  it("runs qwen3:4b and cogito:8b on ollama and claude-haiku-5-5 on anthropic", () => {
    expect(session.models.map((m) => [m.id, m.provider, m.model])).toEqual([
      ["qwen3-4b", "ollama", "qwen3:4b"],
      ["cogito-8b", "ollama", "cogito:8b"],
      ["haiku-5-5", "anthropic", "claude-haiku-5-5"],
    ])
  })

  it("runs >= 3, a fixed seed, one cell at a time", () => {
    expect(session.runs ?? 1).toBeGreaterThanOrEqual(3)
    expect(session.seed).toBeNumber()
    expect(session.concurrency).toBe(1)
  })

  it("a 3-run cell fits one 590 s foreground chunk", () => {
    expect((session.runs ?? 1) * (session.timeoutMs ?? 0)).toBeLessThanOrEqual(570_000)
  })
})

describe("resource-meter-ablation — tasks under a binding cap", () => {
  it("carries the five tasks, each capped and without a per-task wall", () => {
    const tasks = session.tasks ?? []
    expect(tasks.map((t) => t.id)).toEqual([...RESOURCE_METER_TASK_IDS])
    expect(tasks).toHaveLength(5)
    for (const t of tasks) {
      expect(t.maxIterations).toBe(RESOURCE_METER_MAX_ITERATIONS)
      expect(t.timeoutSec).toBeUndefined()
    }
  })

  it("the cap is tighter than every frozen definition and only the cap and wall change", () => {
    const frozen = [...H3_TASKS, ...LH_TASKS]
    for (const t of session.tasks ?? []) {
      const source = frozen.find((f) => f.id === t.id)
      if (source === undefined) throw new Error(`no frozen source for ${t.id}`)
      expect(source.maxIterations ?? Infinity).toBeGreaterThan(RESOURCE_METER_MAX_ITERATIONS)
      const { maxIterations: _a, timeoutSec: _b, ...sourceRest } = source
      const { maxIterations: _c, timeoutSec: _d, ...rest } = t
      expect(rest).toEqual(sourceRest)
    }
  })

  it("every task is graded deterministically (verifiable command, no judge rubric)", () => {
    for (const t of session.tasks ?? []) {
      expect(t.successCriteria?.type).toBe("verifiable")
      expect(t.dimensionRubrics).toBeUndefined()
    }
  })
})

describe("sessionTaskPool — the CLI guard resolves the same tasks runSession runs", () => {
  it("resolves the session's own capped tasks, which ALL_TASKS does not hold", () => {
    const pool = sessionTaskPool(session)
    const resolved = resolveTasks(session, pool)
    expect(resolved.map((t) => t.id)).toEqual([...RESOURCE_METER_TASK_IDS])
    expect(() => assertNonEmptySelection({ tasks: resolved, variants: session.harnessVariants })).not.toThrow()
    // The bug this pins: against ALL_TASKS the capped H3 copies are not found.
    expect(resolveTasks(session, ALL_TASKS).map((t) => t.id)).not.toContain("h3-todo-heavy")
  })

  it("a --task filter keeps resolving against the session's tasks", () => {
    const filtered = { ...session, taskIds: ["lh-debug-green"] }
    expect(resolveTasks(filtered, sessionTaskPool(filtered)).map((t) => t.maxIterations)).toEqual([
      RESOURCE_METER_MAX_ITERATIONS,
    ])
  })

  it("a session without its own tasks resolves against ALL_TASKS", () => {
    expect(sessionTaskPool({})).toBe(ALL_TASKS)
  })
})

describe("resource-meter-ablation — registered on the CLI", () => {
  it("run.ts registers the session under its id", async () => {
    const { SESSIONS } = await import("../src/run.js")
    expect(SESSIONS["resource-meter-ablation"]).toBe(session)
  })
})
