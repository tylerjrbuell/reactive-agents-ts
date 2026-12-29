// Run: bun run repo test packages/benchmarks/src/spikes/catalyst-reality
//
// Zero tokens. Two layers per scenario:
//  1. definition: fixtures, a hidden grader that ACCEPTS the golden outcome and REJECTS the empty one;
//  2. scripted run: the real kernel + bench scoring on the deterministic `test` provider.
import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { parseTrace } from "@reactive-agents/trace"
import { runCell, seedCell } from "./cell.js"
import { HIDDEN_CHECK_PATH } from "./check-script.js"
import { CATALOG_JSON, EMEA_TOTAL } from "./s3-spill-recall.js"
import { buildRepo, EXPECTED } from "./s4-shell-exploration.js"
import { SCENARIOS, SCENARIO_IDS, scenarioById } from "./scenarios.js"
import { validateIssue } from "./fixture-tracker-schema.js"
import type { Scenario, ScenarioInstance } from "./types.js"

const scratch: string[] = []
const tmp = (p: string): string => { const d = mkdtempSync(join(tmpdir(), p)); scratch.push(d); return d }
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }) })

/** Run the hidden check in a fresh working dir holding the fixtures, plus `files` when given. */
function grade(inst: ScenarioInstance, files: ScenarioInstance["golden"]): { pass: number; fail: number; stderr: string } {
  const work = tmp("cr-grade-")
  for (const f of inst.task.fixtures ?? []) { mkdirSync(dirname(join(work, f.path)), { recursive: true }); writeFileSync(join(work, f.path), f.content) }
  for (const f of files) {
    const dest = isAbsolute(f.path) ? f.path : join(work, f.path)
    mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, f.content)
  }
  for (const h of inst.task.hiddenFixtures ?? []) writeFileSync(join(work, h.path), h.content)
  const r = spawnSync("bun", [HIDDEN_CHECK_PATH], { cwd: work, encoding: "utf8", timeout: 30_000 })
  const n = (re: RegExp): number => Number(re.exec(r.stdout)?.[1] ?? NaN)
  return { pass: n(/(\d+) pass/), fail: n(/(\d+) fail/), stderr: r.stderr }
}

describe("suite shape", () => {
  it("has exactly the five scenarios, unique ids, one task id each", () => {
    expect(SCENARIO_IDS).toEqual(["cr-scratch-report", "cr-subagent-continue", "cr-spill-recall", "cr-shell-exploration", "cr-mcp-schema"])
    expect(new Set(SCENARIO_IDS).size).toBe(5)
    expect(scenarioById("cr-spill-recall")?.id).toBe("cr-spill-recall")
    expect(scenarioById("nope")).toBeUndefined()
  })
})

describe.each(SCENARIOS.map((s) => [s.id, s] as const))("definition: %s", (_id, scenario: Scenario) => {
  it("is a self-consistent bench task with a verifiable hidden grader", () => {
    const inst = scenario.make({ cellDir: tmp("cr-def-") })
    expect(inst.id).toBe(scenario.id)
    expect(inst.task.id).toBe(scenario.id)
    expect(inst.task.successCriteria).toEqual({ type: "verifiable", command: `bun ${HIDDEN_CHECK_PATH}`, partialCredit: true })
    expect(inst.task.hiddenFixtures?.some((h) => h.path === HIDDEN_CHECK_PATH)).toBe(true)
    expect(inst.script.length).toBeGreaterThan(1)
    expect(inst.lint.requiredTools.length).toBeGreaterThan(0)
    // the hidden check is never visible to the agent
    expect(inst.task.fixtures?.some((f) => f.path === HIDDEN_CHECK_PATH)).toBeFalsy()
  })

  it("grader accepts the golden outcome and rejects an empty run", () => {
    const cellDir = tmp("cr-gold-")
    const inst = scenario.make({ cellDir })
    seedCell(inst)
    const ok = grade(inst, inst.golden)
    expect({ id: scenario.id, fail: ok.fail, err: ok.fail ? ok.stderr : "" }).toEqual({ id: scenario.id, fail: 0, err: "" })
    expect(ok.pass).toBeGreaterThan(0)
    const bare = scenario.make({ cellDir: tmp("cr-bare-") })
    seedCell(bare)
    const none = grade(bare, [])
    expect(none.fail).toBeGreaterThan(0)
  })
})

describe("scenario specifics", () => {
  it("3: the spilled payload is ~135KB and the sum is non-trivial", () => {
    expect(CATALOG_JSON.length).toBeGreaterThanOrEqual(130_000)
    expect(CATALOG_JSON.length).toBeLessThanOrEqual(150_000)
    expect(EMEA_TOTAL).toBeGreaterThan(1000)
  })

  it("4: the throwaway repo lives under cellDir and matches the expected answers", () => {
    const cellDir = tmp("cr-repo-")
    const inst = scenarioById("cr-shell-exploration")!.make({ cellDir })
    seedCell(inst)
    const repo = join(cellDir, "repo")
    expect(existsSync(join(repo, ".git"))).toBe(true)
    expect(repo.startsWith(process.cwd())).toBe(false)
    const run = (...a: string[]): string => spawnSync("git", a, { cwd: repo, encoding: "utf8" }).stdout.trim()
    expect(run("rev-list", "--count", "HEAD")).toBe(String(EXPECTED.commits))
    expect(run("branch", "--show-current")).toBe(EXPECTED.branch)
    expect(run("tag", "--list")).toBe(EXPECTED.tag)
    expect(run("log", "-1", "--format=%s")).toBe(EXPECTED.latestSubject)
    expect(run("show-ref", "refs/heads/main").split(" ")[1]).toBe(EXPECTED.mainRef)
    expect(run("branch", "--list").split("\n").length).toBe(EXPECTED.branchCount)
    const todo = Number(spawnSync("sh", ["-c", "grep -rn TODO src | wc -l"], { cwd: repo, encoding: "utf8" }).stdout.trim())
    expect(todo).toBe(EXPECTED.todoCount)
    expect(Number(spawnSync("sh", ["-c", "wc -l < src/config.ts"], { cwd: repo, encoding: "utf8" }).stdout.trim())).toBe(EXPECTED.configLines)
    // Fault #4: prompt must explicitly ask for refs/heads/main without the commit SHA
    expect(inst.task.prompt).toContain("refs/heads/main")
    expect(inst.task.prompt).toMatch(/without.*commit SHA/i)
    buildRepo(join(tmp("cr-repo2-"), "r")) // idempotent builder on a fresh dir
  })

  it("1: the out-of-root path is outside the run's working dir and the repo cwd", () => {
    const inst = scenarioById("cr-scratch-report")!.make({ cellDir: tmp("cr-s1-") })
    expect(inst.task.prompt).toContain("outside-root")
    expect(inst.task.fixtures).toBeUndefined()
  })

  it("5: the tracker schema names each wrong field, and accepts the repaired call", () => {
    const bad = validateIssue({ project: { key: "web" }, issue: { title: "x", severity: "urgent", due: "Jan 8", reporter: { email: "nope" }, links: [{ url: "status" }] } })
    expect(bad.map((p) => p.split(":")[0])).toEqual(["project.key", "issue.title", "issue.severity", "issue.due", "issue.reporter.email", "issue.links[0].url"])
    const inst = scenarioById("cr-mcp-schema")!.make({ cellDir: tmp("cr-s5b-") })
    const turn = inst.script[0] as { toolCall: { args: Record<string, unknown> } }
    expect(validateIssue(turn.toolCall.args)).toEqual([])
  })
})

describe("scripted run (deterministic test provider, real kernel + scoring)", () => {
  const live = SCENARIOS.map((s) => [s.id, s] as const)
  it.each(live)("%s: runs, grades and records the scripted tool calls", async (_id, scenario: Scenario) => {
    const traceDir = tmp("cr-trace-")
    const cell = await runCell({ scenario, model: { id: "test", provider: "test", model: "test" }, traceDir, timeoutMs: 90_000 })
    expect(cell.traceFile).not.toBeNull()
    const events = parseTrace(readFileSync(cell.traceFile!, "utf8")).events
    const called = new Set(events.filter((e) => e.kind === "tool-call-end").map((e) => (e as { toolName: string }).toolName))
    const missing = cell.instance.lint.requiredTools.filter((t) => !called.has(t))
    // a scripted tool turn eaten by a classifier would still print a plausible output; assert on the trace
    expect({ id: scenario.id, missing, called: [...called] }).toEqual({ id: scenario.id, missing: [], called: expect.any(Array) })
    const want = cell.instance.scriptedAccuracy ?? 1
    expect({ id: scenario.id, accuracy: cell.accuracy }).toEqual({ id: scenario.id, accuracy: want })
    if (want === 1) expect(cell.solved).toBe(true)
  }, 150_000)
})
