// File: src/spikes/catalyst-reality/run.ts
//
// Catalyst reality suite runner: five messy-real-world scenarios x tiers x k, serial, one
// model at a time (tier outermost), each cell ONE `runSession`, then the trace lint.
// Resumable: re-invoke with the same --out. Pattern: spikes/v020-local-proof.ts.
//
// DECISION RULE (stated before any measurement): a cell is CLEAN iff its hidden grader
// scores accuracy 1 AND the trace lint reports 0 violations. The suite GATE is stricter
// than solving: ANY lint violation in ANY cell fails it, solved or not, because each rule
// names a harness fault found in QA rounds 1-11. A cell that errored or returned no run also
// fails it (zero lint hits on a cell that never ran prove nothing). Solve rate, BTpS, SpS, prefix stability
// and terminatedBy are reported beside it and never decide the gate.
//
//   bun run src/spikes/catalyst-reality/run.ts --dry-run [--tier qwen3:4b,cogito:8b,qwen3:14b]
//   bun run src/spikes/catalyst-reality/run.ts --provider ollama --tier qwen3:4b --k 3 \
//     --out <abs.json> --trace-root <abs dir> [--scenario cr-spill-recall,...] [--budget-sec 585] [--allow-contention]
//   bun run src/spikes/catalyst-reality/run.ts --provider anthropic --tier claude-haiku-4-5 ...   (skips at $0.00 without a key)
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { execSync } from "node:child_process"
import { checkContention, formatContention } from "../../preflight-provenance.js"
import { H3_TIERS } from "../../h3/run-h3.js"
import type { ModelVariant } from "../../types.js"
import { runCell } from "./cell.js"
import { SCENARIO_IDS, scenarioById } from "./scenarios.js"
import { leakReport, leakViolations, lintDir, readTraceFiles, realTraceDir, runIdsOf, snapshotTraceDir, withIsolatedHome } from "./trace-lint-io.js"
import { summarize, type RealitySummary } from "./reality-metrics.js"
import type { LintViolation } from "./trace-lint.js"

export type Provider = "ollama" | "anthropic"
export const DEFAULT_OLLAMA_TIERS: ReadonlyArray<string> = ["qwen3:4b", "cogito:8b", "qwen3:14b"]
export const DEFAULT_ANTHROPIC_TIERS: ReadonlyArray<string> = ["claude-haiku-4-5"]
/** Local decoding window and residency every Ollama cell runs with. */
export const OLLAMA_MODEL_PARAMS = { numCtx: 8192, ollamaKeepAlive: "15m" } as const

export interface RunOpts {
  readonly provider: Provider
  readonly tiers: ReadonlyArray<string>
  readonly scenarios: ReadonlyArray<string>
  readonly k: number
  readonly out: string | undefined
  readonly traceRoot: string | undefined
  readonly dryRun: boolean
  readonly budgetSec: number
  readonly cellTimeoutSec: number
  readonly allowContention: boolean
}

export interface PlanCell { readonly cellId: string; readonly tier: string; readonly scenario: string; readonly run: number }

const flag = (argv: ReadonlyArray<string>, name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

/** Parse argv. Returns an error string instead of exiting, so tests can pin every refusal. */
export function parseRunArgs(argv: ReadonlyArray<string>): { readonly opts: RunOpts } | { readonly error: string } {
  const provider = flag(argv, "provider") ?? "ollama"
  if (provider !== "ollama" && provider !== "anthropic") return { error: `--provider must be ollama|anthropic, got ${provider}` }
  const tiers = flag(argv, "tier")?.split(",").filter(Boolean) ?? (provider === "ollama" ? DEFAULT_OLLAMA_TIERS : DEFAULT_ANTHROPIC_TIERS)
  const scenarios = flag(argv, "scenario")?.split(",").filter(Boolean) ?? SCENARIO_IDS
  const unknown = scenarios.filter((s) => scenarioById(s) === undefined)
  if (unknown.length > 0) return { error: `unknown scenario: ${unknown.join(",")} (known: ${SCENARIO_IDS.join(",")})` }
  const k = Number(flag(argv, "k") ?? "3")
  if (!Number.isInteger(k) || k < 1) return { error: `--k must be a positive integer, got ${flag(argv, "k")}` }
  const out = flag(argv, "out")
  const traceRoot = flag(argv, "trace-root")
  const dryRun = argv.includes("--dry-run")
  for (const [n, p] of [["out", out], ["trace-root", traceRoot]] as const) {
    if (p !== undefined && !isAbsolute(p)) return { error: `--${n} must be an absolute path, got ${p}` }
  }
  if (!dryRun && (out === undefined || traceRoot === undefined)) return { error: "usage: --out <abs.json> --trace-root <abs dir> [--provider ollama|anthropic] [--tier a,b] [--scenario x,y] [--k 3] [--dry-run]" }
  if (provider === "ollama") {
    const bad = tiers.filter((t) => H3_TIERS[t] === undefined || H3_TIERS[t]!.provider !== "ollama")
    if (bad.length > 0) return { error: `unknown ollama tier: ${bad.join(",")} (known: ${Object.values(H3_TIERS).filter((m) => m.provider === "ollama").map((m) => m.id).join(",")})` }
  }
  return { opts: { provider, tiers, scenarios, k, out, traceRoot, dryRun, budgetSec: Number(flag(argv, "budget-sec") ?? "585"), cellTimeoutSec: Number(flag(argv, "cell-timeout-sec") ?? "240"), allowContention: argv.includes("--allow-contention") } }
}

/** Tier outermost (one model resident at a time), then run, then scenario. */
export function planCells(opts: Pick<RunOpts, "tiers" | "scenarios" | "k">): PlanCell[] {
  const cells: PlanCell[] = []
  for (const tier of opts.tiers) for (let run = 0; run < opts.k; run++) for (const scenario of opts.scenarios) cells.push({ cellId: `${tier}|${scenario}|${run}`, tier, scenario, run })
  return cells
}

export function formatPlan(opts: RunOpts): string {
  const cells = planCells(opts)
  return [
    `catalyst-reality plan: provider=${opts.provider} tiers=${opts.tiers.join(",")} scenarios=${opts.scenarios.length} k=${opts.k} cells=${cells.length} (serial, one model at a time, 0 model calls in --dry-run)`,
    ...(opts.provider === "ollama" ? [`ollama params: num_ctx=${OLLAMA_MODEL_PARAMS.numCtx} keep_alive=${OLLAMA_MODEL_PARAMS.ollamaKeepAlive}`] : []),
    ...cells.map((c, i) => `${String(i + 1).padStart(3)}. ${c.cellId}`),
  ].join("\n")
}

export interface KeyStatus { readonly found: boolean; readonly source: "env" | ".env" | null }

/**
 * Is `ANTHROPIC_API_KEY` set, in `env` or in any dotenv file of `envFilePaths` (first hit wins)?
 * Never returns the key.
 */
export function anthropicKeyStatus(env: Readonly<Record<string, string | undefined>>, envFilePaths: string | ReadonlyArray<string>): KeyStatus {
  if ((env["ANTHROPIC_API_KEY"] ?? "").trim().length > 0) return { found: true, source: "env" }
  const paths = typeof envFilePaths === "string" ? [envFilePaths] : envFilePaths
  for (const p of paths) {
    if (!existsSync(p)) continue
    if (readFileSync(p, "utf8").split("\n").some((l) => /^\s*(export\s+)?ANTHROPIC_API_KEY\s*=\s*["']?[^"'\s#]+/.test(l))) return { found: true, source: ".env" }
  }
  return { found: false, source: null }
}

/**
 * `.env` locations to search: this checkout's, then the main checkout's. In a git worktree
 * `git rev-parse --git-common-dir` names the main checkout's `.git`, whose parent holds the shared `.env`.
 * `commonDir` is that command's output (relative paths resolve against `repoRoot`); `undefined` when git is unavailable.
 */
export function envFileCandidates(repoRoot: string, commonDir: string | undefined): ReadonlyArray<string> {
  const own = join(repoRoot, ".env")
  if (commonDir === undefined || commonDir.trim().length === 0) return [own]
  const main = join(resolve(repoRoot, commonDir.trim()), "..", ".env")
  return main === own ? [own] : [own, main]
}

const gitCommonDir = (cwd: string): string | undefined => { try { return execSync("git rev-parse --git-common-dir", { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() } catch { return undefined } }

export const skipMessage = (): string => "catalyst-reality: SKIPPED provider=anthropic: no ANTHROPIC_API_KEY in the environment or the repo .env. Cost: $0.00. No model calls made."

export function modelFor(provider: Provider, tier: string): ModelVariant {
  if (provider === "anthropic") return { id: tier, provider: "anthropic", model: tier, contextTier: "frontier" }
  // `parseRunArgs` already refused any tier outside H3_TIERS.
  return H3_TIERS[tier]!
}

export interface CellRecord extends PlanCell {
  readonly solved: boolean
  readonly accuracy: number | null
  readonly status: string
  /** Error text when the cell never produced a graded run; null otherwise. */
  readonly error: string | null
  readonly billedTokens: number | null
  readonly tokens: number
  readonly durationMs: number
  readonly traceDir: string
  readonly violations: ReadonlyArray<LintViolation>
  readonly clean: boolean
  readonly startedAt: string
}

export interface RealityResults {
  readonly suite: "catalyst-reality"
  readonly gitSha: string
  readonly provider: Provider
  readonly k: number
  readonly cells: ReadonlyArray<CellRecord>
  readonly leaks: { readonly leaked: ReadonlyArray<string>; readonly foreign: ReadonlyArray<string> }
  readonly summary: RealitySummary | null
  /** True iff every cell is clean and nothing leaked. Null while no cell has run. */
  readonly gatePassed: boolean | null
}

/** A cell that errored or returned no run never ran: zero lint hits on it prove nothing. */
export const cellErrored = (c: Pick<CellRecord, "status">): boolean => c.status === "error" || c.status === "no-run"

/**
 * Suite gate: null while no cell has run; false when any cell errored/never ran or any
 * lint violation (cell or leak) exists; true otherwise.
 */
export function computeGate(cells: ReadonlyArray<Pick<CellRecord, "status">>, violationCount: number): boolean | null {
  if (cells.length === 0) return null
  return violationCount === 0 && !cells.some(cellErrored)
}

const gitSha = (): string => { try { return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim() } catch { return "unknown" } }

function persist(out: string, r: RealityResults): void {
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(`${out}.tmp`, JSON.stringify(r, null, 2), "utf8")
  renameSync(`${out}.tmp`, out)
}

async function runSuite(opts: RunOpts & { readonly out: string; readonly traceRoot: string }): Promise<void> {
  const modelsToCheck = opts.tiers.map((t) => modelFor(opts.provider, t).model)
  if (opts.provider === "ollama") {
    const c = await checkContention(modelsToCheck)
    if (!c.ok) { console.error(formatContention(c, opts.allowContention)); if (!opts.allowContention) process.exit(2) }
  }
  let results: RealityResults = existsSync(opts.out)
    ? (JSON.parse(readFileSync(opts.out, "utf8")) as RealityResults)
    : { suite: "catalyst-reality", gitSha: gitSha(), provider: opts.provider, k: opts.k, cells: [], leaks: { leaked: [], foreign: [] }, summary: null, gatePassed: null }
  const done = new Set(results.cells.map((c) => c.cellId))
  const started = Date.now()
  const real = realTraceDir()
  const before = snapshotTraceDir(real)
  let ran = 0
  let remaining = 0
  await withIsolatedHome(async () => {
    for (const cell of planCells(opts)) {
      if (done.has(cell.cellId)) continue
      if ((Date.now() - started) / 1000 + opts.cellTimeoutSec + 15 > opts.budgetSec) { remaining++; continue }
      const scenario = scenarioById(cell.scenario)!
      const traceDir = join(opts.traceRoot, cell.tier.replace(/[^\w.-]/g, "_"), cell.scenario, `run${cell.run}`)
      const startedAt = new Date().toISOString()
      const r = await runCell({
        scenario, model: modelFor(opts.provider, cell.tier), traceDir, timeoutMs: opts.cellTimeoutSec * 1000,
        ...(opts.provider === "ollama" ? { modelParams: OLLAMA_MODEL_PARAMS } : {}),
      })
      let violations: ReadonlyArray<LintViolation>
      try {
        violations = lintDir(traceDir, () => ({ requiredTools: r.instance.lint.requiredTools }))
      } finally {
        rmSync(r.cellDir, { recursive: true, force: true })
      }
      const rec: CellRecord = {
        ...cell, solved: r.solved, accuracy: r.accuracy, status: r.status, error: r.error, billedTokens: r.billedTokens, tokens: r.tokens,
        durationMs: r.durationMs, traceDir, violations, clean: r.accuracy === 1 && violations.length === 0, startedAt,
      }
      results = { ...results, cells: [...results.cells, rec] }
      persist(opts.out, results)
      ran++
      console.error(`[reality] ${cell.cellId} solved=${rec.solved} acc=${rec.accuracy ?? "-"} ${rec.status} ${rec.billedTokens ?? rec.tokens}tok ${(rec.durationMs / 1000).toFixed(0)}s lint=${violations.length}${violations.length ? ` [${[...new Set(violations.map((v) => v.rule))].join(",")}]` : ""}`)
    }
  })
  const traceDirs = [...new Set(results.cells.map((c) => c.traceDir))]
  // A leaked copy of a suite run carries the SAME run id as the isolated trace, so run ids identify it.
  const leaks = leakReport(before, real, { runIds: runIdsOf(traceDirs), taskMarkers: [] })
  const lintAll = [...results.cells.flatMap((c) => c.violations), ...leakViolations(leaks)]
  results = {
    ...results, leaks,
    summary: summarize(results.cells.map((c) => ({ solved: c.solved, billedTokens: c.billedTokens, tokens: c.tokens, durationMs: c.durationMs })), traceDirs.flatMap((d) => readTraceFiles(d).flatMap((f) => f.events))),
    gatePassed: computeGate(results.cells, lintAll.length),
  }
  persist(opts.out, results)
  console.error(`[reality] ran=${ran} remaining=${remaining} gate=${results.gatePassed} violations=${lintAll.length} errored=${results.cells.filter(cellErrored).length} leaked=${leaks.leaked.length} foreign=${leaks.foreign.length} summary=${JSON.stringify(results.summary)}`)
}

if (import.meta.main) {
  const parsed = parseRunArgs(process.argv.slice(2))
  if ("error" in parsed) { console.error(parsed.error); process.exit(2) }
  const { opts } = parsed
  if (opts.dryRun) { console.log(formatPlan(opts)); process.exit(0) }
  if (opts.provider === "anthropic") {
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..", "..")
    const key = anthropicKeyStatus(process.env, envFileCandidates(repoRoot, gitCommonDir(repoRoot)))
    if (!key.found) { console.log(skipMessage()); process.exit(0) }
  }
  await runSuite({ ...opts, out: opts.out!, traceRoot: opts.traceRoot! })
  process.exit(0)
}
