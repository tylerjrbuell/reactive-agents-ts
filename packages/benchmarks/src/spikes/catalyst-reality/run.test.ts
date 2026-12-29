// Run: bun run repo test packages/benchmarks/src/spikes/catalyst-reality/run.test.ts
import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { RunScore } from "../../types.js"
import { cellError } from "./cell.js"
import { anthropicKeyStatus, computeGate, envFileCandidates, DEFAULT_OLLAMA_TIERS, formatPlan, parseRunArgs, planCells, skipMessage, OLLAMA_MODEL_PARAMS, type RunOpts } from "./run.js"
import { SCENARIO_IDS } from "./scenarios.js"

const scratch: string[] = []
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }) })
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "cr-run-")); scratch.push(d); return d }
const RUN = join(import.meta.dir, "run.ts")
const opts = (argv: string[]): RunOpts => {
  const p = parseRunArgs(argv)
  if ("error" in p) throw new Error(p.error)
  return p.opts
}

describe("parseRunArgs", () => {
  it("defaults to ollama, the three local tiers, all five scenarios, k=3", () => {
    const o = opts(["--dry-run"])
    expect(o).toMatchObject({ provider: "ollama", tiers: ["qwen3:4b", "cogito:8b", "qwen3:14b"], k: 3, dryRun: true })
    expect(o.scenarios).toEqual([...SCENARIO_IDS])
  })
  it("refuses a bad provider, unknown scenario, unknown ollama tier, bad k, relative paths and missing --out", () => {
    expect(parseRunArgs(["--provider", "openai"])).toEqual({ error: expect.stringContaining("--provider") })
    expect(parseRunArgs(["--dry-run", "--scenario", "nope"])).toEqual({ error: expect.stringContaining("unknown scenario") })
    expect(parseRunArgs(["--dry-run", "--tier", "llama9:1b"])).toEqual({ error: expect.stringContaining("unknown ollama tier") })
    expect(parseRunArgs(["--dry-run", "--k", "0"])).toEqual({ error: expect.stringContaining("--k") })
    expect(parseRunArgs(["--out", "rel.json", "--trace-root", "/tmp/t"])).toEqual({ error: expect.stringContaining("absolute") })
    expect(parseRunArgs([])).toEqual({ error: expect.stringContaining("usage") })
  })
  it("an anthropic run takes any model id as a tier", () => {
    expect(opts(["--dry-run", "--provider", "anthropic", "--tier", "claude-haiku-4-5"]).tiers).toEqual(["claude-haiku-4-5"])
  })
})

describe("planCells", () => {
  it("is tier-outermost: one model at a time, never swapped per run", () => {
    const cells = planCells({ tiers: ["a", "b"], scenarios: ["s1", "s2"], k: 2 })
    expect(cells.map((c) => c.cellId)).toEqual(["a|s1|0", "a|s2|0", "a|s1|1", "a|s2|1", "b|s1|0", "b|s2|0", "b|s1|1", "b|s2|1"])
    const tierRuns = cells.map((c) => c.tier).join("").replace(/(.)\1+/g, "$1")
    expect(tierRuns).toBe("ab")
  })
  it("the default plan is 3 tiers x k x 5 scenarios", () => { expect(planCells(opts(["--dry-run", "--k", "2"]))).toHaveLength(3 * 2 * 5) })
  it("formatPlan lists every cell and the ollama window", () => {
    const text = formatPlan(opts(["--dry-run", "--k", "1"]))
    expect(text).toContain("cells=15")
    expect(text).toContain(`num_ctx=${OLLAMA_MODEL_PARAMS.numCtx} keep_alive=${OLLAMA_MODEL_PARAMS.ollamaKeepAlive}`)
    for (const t of DEFAULT_OLLAMA_TIERS) expect(text).toContain(`${t}|cr-spill-recall|0`)
  })
})

describe("anthropicKeyStatus (pure: env + a dotenv path)", () => {
  it("finds the key in env, in the dotenv file, or not at all, and never returns the key", () => {
    const dir = tmp()
    const file = join(dir, ".env")
    expect(anthropicKeyStatus({}, file)).toEqual({ found: false, source: null })
    expect(anthropicKeyStatus({ ANTHROPIC_API_KEY: "  " }, file)).toEqual({ found: false, source: null })
    expect(anthropicKeyStatus({ ANTHROPIC_API_KEY: "sk-x" }, file)).toEqual({ found: true, source: "env" })
    writeFileSync(file, "# ANTHROPIC_API_KEY=commented\nOTHER=1\n")
    expect(anthropicKeyStatus({}, file).found).toBe(false)
    writeFileSync(file, "OTHER=1\nANTHROPIC_API_KEY=sk-ant-file\n")
    expect(anthropicKeyStatus({}, file)).toEqual({ found: true, source: ".env" })
    expect(JSON.stringify(anthropicKeyStatus({ ANTHROPIC_API_KEY: "sk-secret" }, file))).not.toContain("sk-secret")
  })
})

describe("anthropicKeyStatus with several dotenv paths + envFileCandidates (main-checkout .env)", () => {
  it("falls through to a later path and never returns the key", () => {
    const dir = tmp()
    const own = join(dir, "worktree.env")
    const main = join(dir, "main.env")
    writeFileSync(main, "ANTHROPIC_API_KEY=sk-ant-main\n")
    expect(anthropicKeyStatus({}, [own])).toEqual({ found: false, source: null })
    const st = anthropicKeyStatus({}, [own, main])
    expect(st).toEqual({ found: true, source: ".env" })
    expect(JSON.stringify(st)).not.toContain("sk-ant-main")
  })
  it("a worktree's git common dir points at the main checkout .env; own .env searched first", () => {
    const wt = "/w/orca/repo-wt"
    expect(envFileCandidates(wt, "/m/repo/.git")).toEqual([join(wt, ".env"), "/m/repo/.env"])
    expect(envFileCandidates(wt, "../../m/repo/.git")).toEqual([join(wt, ".env"), resolve(wt, "../../m/repo/.git", "..", ".env")])
  })
  it("a plain checkout (common dir .git) or no git yields only its own .env", () => {
    expect(envFileCandidates("/m/repo", ".git")).toEqual(["/m/repo/.env"])
    expect(envFileCandidates("/m/repo", undefined)).toEqual(["/m/repo/.env"])
  })
})

describe("computeGate: an errored cell fails the suite", () => {
  it("is null with no cells, true for all-ok cells, false for any errored or no-run cell even with 0 violations", () => {
    expect(computeGate([], 0)).toBeNull()
    expect(computeGate([{ status: "pass" }, { status: "fail" }], 0)).toBe(true)
    expect(computeGate([{ status: "error" }, { status: "error" }], 0)).toBe(false)
    expect(computeGate([{ status: "pass" }, { status: "error" }], 0)).toBe(false)
    expect(computeGate([{ status: "no-run" }], 0)).toBe(false)
  })
  it("still fails on a lint violation or leak", () => { expect(computeGate([{ status: "pass" }], 1)).toBe(false) })
})

describe("cellError keeps the error text of an errored cell", () => {
  const score = (status: RunScore["status"], output: string): RunScore => ({ runIndex: 0, dimensions: [], tokensUsed: 0, durationMs: 0, status, output })
  it("returns the run output for status error, null for pass/fail, a note when there is no run", () => {
    expect(cellError(score("error", "Error: unknown params key(s) `ollamaKeepAlive`"))).toBe("Error: unknown params key(s) `ollamaKeepAlive`")
    expect(cellError(score("error", ""))).toBe("errored with no message")
    expect(cellError(score("pass", "done"))).toBeNull()
    expect(cellError(score("fail", "wrong"))).toBeNull()
    expect(cellError(undefined)).toContain("no run report")
  })
})

describe("CLI (spawned, zero model calls)", () => {
  it("--dry-run prints the plan for qwen3:4b,cogito:8b,qwen3:14b and creates nothing", () => {
    const dir = tmp()
    const out = join(dir, "out.json")
    const r = spawnSync("bun", [RUN, "--dry-run", "--tier", "qwen3:4b,cogito:8b,qwen3:14b", "--k", "1", "--out", out, "--trace-root", join(dir, "t")], { encoding: "utf8", timeout: 60_000 })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("tiers=qwen3:4b,cogito:8b,qwen3:14b")
    expect(r.stdout).toContain("cells=15")
    expect(r.stdout).toContain("0 model calls")
    expect(existsSync(out)).toBe(false)
    expect(existsSync(join(dir, "t"))).toBe(false)
  })
  it("--provider anthropic without a key skips at $0.00 with a printed reason, exit 0", () => {
    const dir = tmp()
    // The runner looks in the environment and the repo .env: hide the environment key; skip when a repo .env carries one.
    const env = { ...process.env, ANTHROPIC_API_KEY: "" }
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..", "..")
    const commonDir = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim()
    if (anthropicKeyStatus(env, envFileCandidates(repoRoot, commonDir)).found) return
    const r = spawnSync("bun", [RUN, "--provider", "anthropic", "--out", join(dir, "o.json"), "--trace-root", join(dir, "t")], { encoding: "utf8", env, timeout: 60_000 })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`${skipMessage()}\n`)
    expect(r.stdout).toContain("$0.00")
    expect(existsSync(join(dir, "o.json"))).toBe(false)
  })
})
