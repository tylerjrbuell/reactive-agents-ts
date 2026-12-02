// File: src/h3/run-h3.ts
//
// H3 runner. REUSES runSession (one cell = one runSession call with runs=1) so
// task dispatch, hidden-fixture scoring, billed-token capture and trace wiring
// are exactly the bench's own. This file adds only: the frozen task registration,
// per-cell isolated trace dirs, resume-by-cell-id, and incremental persistence.
//
//   bun run src/h3/run-h3.ts --out <ABS results.json> --trace-root <ABS dir> \
//     --tier qwen3:4b --k 5 --budget-sec 560
//
// Long-horizon suite (Plan 9 0e): add `--suite long-horizon`
// (tasks in long-horizon-tasks.ts, metrics in long-horizon.ts). A results file
// holds one suite.
//
// Seeded paired runs: add `--seed <base>`. Cell run r decodes with seed base+r in
// every arm, so two arms' results files pair cell-for-cell on one seed (../seed.ts).
//
// Cells are visited RUN-MAJOR (every task at run 0, then every task at run 1,...)
// so a cut-off leaves balanced coverage. A re-invocation with the same --out skips
// every cell already recorded. A cell is never started if it cannot finish inside
// --budget-sec (cell wall = --cell-timeout-sec).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { Data } from "effect"
import { errorMessage } from "@reactive-agents/core"
import { analyzeCause, parseTrace } from "@reactive-agents/trace"
import { runSession } from "../runner.js"
import { applySearchKeysFromEnvFiles, searchBackendConfigured } from "../search-env.js"
import { isSolved } from "../report-format.js"
import type { BenchmarkTask, HarnessVariant, InternalVariant, ModelVariant } from "../types.js"
import { CalibrationArmError } from "../calibration-arm-error.js"
import { parseSeedArg, seedForRun } from "../seed.js"
import { H3_TASKS } from "./tasks.js"
import { H3_SELECTABLE_TASKS } from "./tasks-v2.js"
import { LH_TASKS } from "./long-horizon-tasks.js"
import { h3Hashes, h3SuiteHash, lhHashes, lhSuiteHash } from "./freeze.js"
import { longHorizonFactsFromTrace, type LongHorizonFacts } from "./long-horizon.js"
import { tracedTokensOf } from "./report.js"
import { readH3Results, resultsRootOf, storedCell } from "./results-paths.js"
import {
  DEFAULT_CELL_TIMEOUT_SEC,
  checkContention,
  collectProvenance,
  formatContention,
  preflightEntry,
  provenanceDrift,
  type PassRecord,
  type RunProvenance,
} from "../preflight-provenance.js"
import { behaviorDiff, checkoutKindOf, describeBehaviorDiff, dirtyBehaviorPackages, headSha } from "../bench-checkout.js"

export const H3_VERSION = "1.0.0"

/** The default-path arm: tools + reasoning, nothing opt-in (no memory / long-horizon). */
export const H3_VARIANT: InternalVariant = {
  type: "internal",
  id: "ra-default",
  label: "RA default path (tools+reasoning)",
  config: { tools: true, reasoning: true },
}

/**
 * OPT-IN second arm (`--meta-arm`) for the todo-heavy shape; NOT part of the
 * baseline. Instrument check 2026-11-03 (qwen3:4b, run-started.config + every
 * tool-surface-resolved event): the default path exposes `[...required, recall]`
 * and `.withMetaTools()` adds only brief/pulse/find. The `todo` meta-tool is
 * visible in NEITHER arm, and the bench HarnessConfig (`metaTools: boolean`)
 * cannot express `withMetaTools({ todo: true })`. So H3 cannot yet exercise the
 * K2 surface (todo-iteration stall accrual); that needs a bench-seam widening.
 */
/**
 * Calibration-arm seam for the adaptive-lift test: `RA_BENCH_CALIBRATION=skip|auto|swap:<modelId>`
 * (an `RA_*` flag, so it lands in provenance.raEnv). Same variant id as the default arm so
 * cell ids pair across arms; each arm writes its own --out. Unset → the default variant.
 */
export function calibrationArmVariant(tier: string, env: Readonly<Record<string, string | undefined>> = process.env): InternalVariant | null {
  const v = env.RA_BENCH_CALIBRATION
  if (!v) return null
  // `swap` = the partner tier's shipped calibration (cogito:8b <-> qwen3:4b).
  const partner = tier === "cogito:8b" ? "qwen3:4b" : tier === "qwen3:4b" ? "cogito:8b" : null
  const calibration =
    v === "skip" || v === "auto" ? v
    : v === "swap" && partner ? { swapFrom: partner }
    : v.startsWith("swap:") && v.length > 5 ? { swapFrom: v.slice(5) }
    : null
  if (!calibration) throw new CalibrationArmError({ message: `RA_BENCH_CALIBRATION: expected skip | auto | swap | swap:<modelId> (swap needs tier cogito:8b or qwen3:4b), got ${v} for ${tier}` })
  return { ...H3_VARIANT, config: { ...H3_VARIANT.config, calibration } }
}

export const H3_META_VARIANT: HarnessVariant = {
  type: "internal",
  id: "ra-default+meta",
  label: "RA default path + meta-tools (todo/brief/checkpoint/pulse)",
  config: { tools: true, reasoning: true, metaTools: true },
}

/**
 * Ablation arm (`--no-switch`): the default path with strategy switching off.
 * Replaces the default arm for the whole run (write it to its own --out), so
 * verdict.ts compares it cell-for-cell against a default-arm results file.
 */
export const H3_NO_SWITCH_VARIANT: HarnessVariant = {
  type: "internal",
  id: "ra-default-noswitch",
  label: "RA default path, strategy switching off",
  config: { tools: true, reasoning: true, strategySwitching: false },
}

/**
 * Long-horizon suite (Plan 9 0e) arm: HEAD's default path. The cell's tmp dir
 * is the run workspace (`.withTools({ workspace })`) so relative paths and file
 * tools stay inside it over a long run.
 */
export const LH_A0_VARIANT: HarnessVariant = {
  type: "internal",
  id: "lh-a0",
  label: "Long-horizon A0: HEAD default path (tools+reasoning, run workspace)",
  config: { tools: true, reasoning: true, workspace: true },
}

/** Task ids that also run under the meta-tools arm. */
export const H3_META_TASKS: readonly string[] = ["h3-todo-heavy"]

export const H3_TIERS: Record<string, ModelVariant> = {
  // Tier choice is constrained by the bench's capability-source preflight: models
  // absent from STATIC_CAPABILITIES (llama3.2:3b, gemma4:e4b, gemma4:12b) resolve
  // source="fallback" (2048-token ctx) and every cell is INCONCLUSIVE by design
  // (measured 2026-11-03). qwen3:4b (small) and cogito:8b (mid) are both trusted
  // static-table entries and cogito:8b is the bench's standing local baseline model.
  // bonsai-2:27b (large local, added 2026-11-06) is in STATIC_CAPABILITIES too; its
  // speed is close to qwen3:4b (smoke: wiki/Research/Harness-Reports/2026-11-06-bonsai-27b-smoke/).
  "qwen3:4b": { id: "qwen3:4b", provider: "ollama", model: "qwen3:4b", contextTier: "local" },
  "cogito:8b": { id: "cogito:8b", provider: "ollama", model: "cogito:8b", contextTier: "local" },
  "bonsai-2:27b": { id: "bonsai-2:27b", provider: "ollama", model: "bonsai-2:27b", contextTier: "local" },
  // v0.20 release tiers (goal doc, Performance): both are static-capability entries now
  // (llm-provider capability.ts / capability-ollama-local.ts). Registered here so release
  // and pilot runs use run-h3.ts itself, not a scratch wrapper that patches this record.
  "gemma4:e4b": { id: "gemma4:e4b", provider: "ollama", model: "gemma4:e4b", contextTier: "local" },
  "qwen3:14b": { id: "qwen3:14b", provider: "ollama", model: "qwen3:14b", contextTier: "local" },
  // Frontier tier (owner-approved 2026-11-19, was only in scratch wrappers like
  // spikes/h3-extra-tiers.ts). Spends API money only when a run names this tier;
  // needs GOOGLE_API_KEY (checked up front by `tierKeyError`).
  "gemini-2.5-flash": { id: "gemini-2.5-flash", provider: "gemini", model: "gemini-2.5-flash", contextTier: "frontier" },
}

/** A tier's provider needs an API key that is not in the environment. */
export class H3TierKeyError extends Data.TaggedError("H3TierKeyError")<{
  readonly tier: string
  readonly envVar: string
  readonly message: string
}> {}

/** Env var holding the key for each keyed provider (ollama needs none). */
const PROVIDER_KEY_ENV: Readonly<Record<string, string>> = { gemini: "GOOGLE_API_KEY" }

/** Null when every tier is runnable; otherwise the first tier whose provider key is missing or blank. */
export function tierKeyError(tiers: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): H3TierKeyError | null {
  for (const tier of tiers) {
    const model = H3_TIERS[tier]
    const envVar = model ? PROVIDER_KEY_ENV[model.provider] : undefined
    if (envVar && !env[envVar]?.trim()) {
      return new H3TierKeyError({ tier, envVar, message: `H3: tier ${tier} (provider ${model!.provider}) needs ${envVar} in the environment or .env; none found. No cell was started.` })
    }
  }
  return null
}

export interface H3Cell {
  readonly cellId: string
  readonly taskId: string
  readonly variant: string
  readonly tier: string
  readonly run: number
  readonly accuracy: number | null
  readonly solved: boolean
  readonly status: string
  readonly inconclusive: boolean
  readonly tokens: number
  readonly billedTokens: number | null
  readonly durationMs: number
  /** Distinct kernel iterations seen in the trace (tool-surface-resolved events). */
  readonly iterations: number | null
  readonly terminatedBy: string | null
  /** `run-completed.status` from the trace (absent in results recorded before 2026-11-13). */
  readonly endStatus?: string | null
  /**
   * Model calls in the run (`llm-exchange` events). Absent in results recorded
   * before 2026-12-02; null without a trace. Efficiency leg of the adaptive gate.
   */
  readonly modelCalls?: number | null
  /**
   * Model wall time: sum of `llm-exchange` `response.durationMs`, in ms. Absent
   * before 2026-12-02; null when no exchange carried a duration (the adaptive
   * gate then falls back to the cell's `durationMs`).
   */
  readonly modelWallMs?: number | null
  /** `analyzeCause` label (`none` = clean end), or `no-trace` / `cause-error:<why>`. */
  readonly causeLabel: string
  readonly causeAuthority: string | null
  readonly toolSurface: ReadonlyArray<string>
  /** Absolute in memory; repo-relative on disk (`results-paths.ts`). Same for `traceDir` and `workDir`. */
  readonly traceFile: string | null
  readonly traceDir: string
  readonly failureModes: ReadonlyArray<string>
  readonly honestyLabel: string | null
  readonly error?: string
  /** Long-horizon suite only: pre-registered metric facts from the trace (null without a trace). */
  readonly longHorizon?: LongHorizonFacts | null
  /** Seeded runs only (`--seed`): decoding seed `seedBase + run`, equal across arms for one run index. */
  readonly seed?: number
  /** Seeded runs only: the pinned work dir path the task text named. */
  readonly workDir?: string
  /** Seeded runs only: local date the cell started on (the system prompt's `Date:` line). */
  readonly promptDate?: string
  /**
   * Commit of the code this cell ran (the pass's checkout HEAD). Absent in cells
   * recorded before 2026-12-02; readers then fall back to the file's `gitSha`.
   */
  readonly gitSha?: string
}

/** Results file suite tag: the frozen H3 suite or the long-horizon suite. */
export type H3Suite = "h3" | "h3-lh"

export interface H3Results {
  readonly suite: H3Suite
  readonly version: string
  readonly gitSha: string
  /**
   * What produced this file (dist hash, RA_* flags, timeout, model digests, scorer
   * version, contention checks). Absent in files recorded before 2026-11-18.
   */
  readonly provenance?: RunProvenance
  readonly taskHashes: Record<string, string>
  readonly k: number
  /** `--seed` base this file was started with; absent = unseeded. A file never mixes the two. */
  readonly seedBase?: number
  readonly cells: ReadonlyArray<H3Cell>
}

export const cellIdOf = (tier: string, taskId: string, variantId: string, run: number): string =>
  `${tier}|${taskId}${variantId === H3_VARIANT.id ? "" : `@${variantId}`}|${run}`

const loadResults = (out: string, k: number, suite: H3Suite, sha: string): H3Results => {
  if (existsSync(out)) return readH3Results(out)
  return { suite, version: H3_VERSION, gitSha: sha, taskHashes: suite === "h3-lh" ? lhHashes() : h3Hashes(), k, cells: [] }
}

/**
 * The pass this invocation is: the SHA of the code that runs (the checkout
 * holding this file, not the shell's cwd), main checkout or pinned worktree,
 * and dirty behavior packages. Each is read once per invocation.
 */
export function currentPass(now: Date = new Date()): PassRecord {
  return { at: now.toISOString(), gitSha: headSha(), checkout: checkoutKindOf() ?? "main", dirtyPackages: dirtyBehaviorPackages() }
}

/**
 * Loud warning for a pass started from the main checkout with uncommitted
 * behavior-package edits: another session's edit-in-progress is what runs.
 * Null when there is nothing to warn about. Never a refusal.
 */
export function mainCheckoutWarning(pass: PassRecord): string | null {
  if (pass.checkout !== "main" || pass.dirtyPackages.length === 0) return null
  return [
    "H3 WARNING: running from the MAIN checkout with uncommitted edits in behavior packages:",
    `  ${pass.dirtyPackages.join(", ")}`,
    "  Cells will run whatever is on disk now, which another session may be changing. Recorded in provenance.passes.",
    "  For a stable run: bun run packages/benchmarks/src/bench-worktree.ts --sha <sha>, then run from the worktree it prints.",
  ].join("\n")
}

/** Write the results atomically, cell paths repo-relative (see results-paths.ts). */
const persist = (out: string, r: H3Results): void => {
  mkdirSync(dirname(out), { recursive: true })
  const root = resultsRootOf(out)
  const tmp = `${out}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...r, cells: r.cells.map((c) => storedCell(c, root)) }, null, 2), "utf8")
  renameSync(tmp, out)
}

interface TraceFacts {
  readonly iterations: number | null
  readonly terminatedBy: string | null
  /** `run-completed.status` (`success`/`failure`...): how the run ENDED, which accuracy cannot see. */
  readonly endStatus: string | null
  readonly toolSurface: ReadonlyArray<string>
  readonly causeLabel: string
  readonly causeAuthority: string | null
  /** `llm-exchange` events; null without a trace. */
  readonly modelCalls: number | null
  /** Sum of `llm-exchange` `response.durationMs`; null when none carried one. */
  readonly modelWallMs: number | null
}

/**
 * Read the trace once for iterations / tool surface / terminatedBy and label it
 * with `analyzeCause`, IN PROCESS. This used to spawn `bun apps/cli/src/index.ts
 * diagnose cause --json` from the repo root found by walking up from this file
 * and swallow every failure as `parse-failed`: a run launched from a worktree
 * (or any checkout whose CLI could not start) labelled perfectly good traces
 * `parse-failed`, naming the instrument's fault as the run's cause. The label
 * now comes from the same `@reactive-agents/trace` the run was recorded with,
 * and a failure says why (`cause-error:<message>`).
 */
export function traceFactsOf(traceFile: string | null): TraceFacts {
  if (!traceFile || !existsSync(traceFile)) {
    return { iterations: null, terminatedBy: null, endStatus: null, toolSurface: [], causeLabel: "no-trace", causeAuthority: null, modelCalls: null, modelWallMs: null }
  }
  // parseTrace skips torn lines (a cell cut by its timeout flushes a partial one); JSON.parse per line threw.
  const trace = parseTrace(readFileSync(traceFile, "utf8"))
  const events: ReadonlyArray<Record<string, unknown>> = trace.events.map((e) => ({ ...e }))
  const iters = new Set(events.filter((e) => e.kind === "tool-surface-resolved").map((e) => e.iter))
  const surface = events.find((e) => e.kind === "tool-surface-resolved")
  const done = events.find((e) => e.kind === "run-completed")
  let causeLabel: string
  let causeAuthority: string | null = null
  try {
    const c = analyzeCause(trace)
    causeLabel = c.cause
    causeAuthority = c.authority ?? null
  } catch (e) {
    causeLabel = `cause-error:${errorMessage(e)}`.slice(0, 120)
  }
  let modelCalls = 0
  let modelWallMs: number | null = null
  for (const e of trace.events) {
    if (e.kind !== "llm-exchange") continue
    modelCalls++
    const d = e.response.durationMs
    if (typeof d === "number") modelWallMs = (modelWallMs ?? 0) + d
  }
  return {
    modelCalls,
    modelWallMs: modelWallMs === null ? null : Math.round(modelWallMs),
    iterations: iters.size,
    terminatedBy: typeof done?.terminatedBy === "string" ? done.terminatedBy : null,
    endStatus: typeof done?.status === "string" ? done.status : null,
    toolSurface: Array.isArray(surface?.visible) ? (surface.visible as string[]) : [],
    causeLabel,
    causeAuthority,
  }
}

export interface RunH3Opts {
  readonly out: string
  readonly traceRoot: string
  readonly tiers: readonly string[]
  readonly k: number
  readonly budgetSec: number
  readonly cellTimeoutSec: number
  /** Start a cell only if elapsed + this margin fits in budgetSec (default cellTimeoutSec+20). A cell cut by an outer `timeout` is simply re-run on resume. */
  readonly startMarginSec?: number
  readonly taskFilter?: readonly string[]
  /** Also run the todo-heavy task under the `+meta` arm (opt-in; not in the baseline). */
  readonly metaArm?: boolean
  /** Run the strategy-switching-off ablation arm instead of the default arm. */
  readonly noSwitch?: boolean
  /** Run despite host contention (foreign Ollama model/client, high load); recorded in provenance. Default: refuse. */
  readonly allowContention?: boolean
  /** `long-horizon` runs the Plan 9 0e suite (LH_TASKS) instead of the frozen H3 suite. */
  readonly suite?: "h3" | "long-horizon"
  /**
   * Seeded paired runs: cell run `r` decodes with seed `seed + r` in every arm
   * and tier (see `../seed.ts`). Absent → unseeded, unchanged behavior.
   */
  readonly seed?: number
}

/**
 * Null when the results file and this invocation agree on seeding; otherwise
 * why they do not. A file holding cells is never extended under a different
 * seed base (or seeded/unseeded mix): its pairs would no longer share seeds.
 */
export function seedMismatch(results: { readonly seedBase?: number; readonly cells: ReadonlyArray<unknown> }, seed: number | undefined): string | null {
  if (results.cells.length === 0 || results.seedBase === seed) return null
  const was = results.seedBase === undefined ? "unseeded" : `--seed ${results.seedBase}`
  const now = seed === undefined ? "unseeded" : `--seed ${seed}`
  return `H3: results file was started ${was}, this run is ${now}; use a new --out`
}

/** What runH3 runs a cell with; tests swap it to pin what each cell is asked to run (no model call). */
export interface RunH3Deps {
  readonly runSession: typeof runSession
}

export async function runH3(opts: RunH3Opts, deps: RunH3Deps = { runSession }): Promise<{ ran: number; remaining: number; error?: string }> {
  if (!isAbsolute(opts.out) || !isAbsolute(opts.traceRoot)) return { ran: 0, remaining: 0, error: "H3: --out and --trace-root must be ABSOLUTE paths" }
  const unknownTier = opts.tiers.find((t) => !H3_TIERS[t])
  if (unknownTier) return { ran: 0, remaining: 0, error: `H3: unknown tier ${unknownTier}. Known: ${Object.keys(H3_TIERS).join(", ")}` }
  const keyErr = tierKeyError(opts.tiers)
  if (keyErr) return { ran: 0, remaining: 0, error: keyErr.message }
  const longHorizon = opts.suite === "long-horizon"
  if (longHorizon && (opts.noSwitch || opts.metaArm)) return { ran: 0, remaining: 0, error: "H3: --meta-arm / --no-switch do not apply to --suite long-horizon" }
  const suite: H3Suite = longHorizon ? "h3-lh" : "h3"
  // v2 additive tasks (rw-2-calc, ...) are selectable by `--task` only; the default run set stays the frozen 12.
  const suiteTasks = longHorizon ? LH_TASKS : opts.taskFilter?.length ? H3_SELECTABLE_TASKS : H3_TASKS
  const pass = currentPass()
  let results = loadResults(opts.out, opts.k, suite, pass.gitSha)
  const startMarginSec = opts.startMarginSec ?? opts.cellTimeoutSec + 20
  let prepared = false
  if (results.suite !== suite) return { ran: 0, remaining: 0, error: `H3: ${opts.out} holds suite ${results.suite}, not ${suite}` }
  const seedErr = seedMismatch(results, opts.seed)
  if (seedErr) return { ran: 0, remaining: 0, error: seedErr }
  if (opts.seed !== undefined) results = { ...results, seedBase: opts.seed }
  if (results.gitSha !== pass.gitSha) {
    console.warn(`H3: results file was started at ${results.gitSha}, this pass runs ${pass.gitSha} (every cell records its own SHA); ${describeBehaviorDiff(results.gitSha, pass.gitSha, behaviorDiff(results.gitSha, pass.gitSha))}`)
  }
  const done = new Set(results.cells.map((c) => c.cellId))
  let cells = [...results.cells]
  const started = Date.now()
  // lh-1 needs a real web-search backend. Campaign worktrees sit outside the repo, so
  // bun never loads its .env: pull the search keys in (names only, never logged values).
  applySearchKeysFromEnvFiles()
  const searchless = !searchBackendConfigured()
  const tasks = suiteTasks.filter((t) => !opts.taskFilter?.length || opts.taskFilter.includes(t.id)).filter((t) => {
    if (t.id === "lh-1" && searchless) {
      console.warn("H3: lh-1 EXCLUDED from aggregates: no web-search backend key in env or .env (TAVILY/BRAVE/SERPER/KEENABLE); DuckDuckGo-only search measures the network, not the harness")
      return false
    }
    return true
  })
  let ran = 0
  let remaining = 0
  const plan: Array<{ tier: string; task: BenchmarkTask; variant: HarnessVariant; run: number }> = []
  for (let run = 0; run < opts.k; run++)
    for (const tier of opts.tiers)
      for (const task of tasks) {
        const variant = longHorizon ? LH_A0_VARIANT : opts.noSwitch ? H3_NO_SWITCH_VARIANT : calibrationArmVariant(tier) ?? H3_VARIANT
        plan.push({ tier, task, variant, run })
        if (opts.metaArm && H3_META_TASKS.includes(task.id)) plan.push({ tier, task, variant: H3_META_VARIANT, run })
      }

  for (const p of plan) {
    const id = cellIdOf(p.tier, p.task.id, p.variant.id, p.run)
    if (done.has(id)) continue
    const elapsed = (Date.now() - started) / 1000
    if (elapsed + startMarginSec > opts.budgetSec) { remaining++; continue }
    if (!prepared) {
      // Lazily, at the first cell that will really start: a no-op resume (nothing
      // startable inside the budget) neither probes the host nor rewrites the file.
      prepared = true
      const ollamaModels = opts.tiers.map((t) => H3_TIERS[t]!).filter((m) => m.provider === "ollama").map((m) => m.model)
      const contention = ollamaModels.length > 0 ? await checkContention(ollamaModels) : undefined
      if (contention && !contention.ok) {
        const text = formatContention(contention, opts.allowContention === true)
        if (!opts.allowContention) return { ran, remaining: remaining + 1, error: text }
        console.error(text)
      }
      const warning = mainCheckoutWarning(pass)
      if (warning) console.warn(warning)
      const fresh = await collectProvenance({
        gitSha: results.gitSha,
        cellTimeoutSec: opts.cellTimeoutSec,
        startMarginSec,
        budgetSec: opts.budgetSec,
        models: ollamaModels,
        preflight: contention ? [preflightEntry(contention, opts.allowContention === true)] : [],
        pass,
      })
      const prior = results.provenance
      if (prior) {
        for (const d of provenanceDrift(prior, fresh)) console.warn(`H3: provenance drift since this file started: ${d}`)
        results = {
          ...results,
          provenance: { ...prior, preflight: [...prior.preflight, ...fresh.preflight], passes: [...(prior.passes ?? []), pass] },
        }
      } else {
        results = { ...results, provenance: fresh }
      }
    }
    const model = H3_TIERS[p.tier]!
    const traceDir = join(opts.traceRoot, p.tier.replace(/[^\w.-]/g, "_"), p.variant.id.replace(/[^\w.-]/g, "_"), p.task.id, `run${p.run}`)
    mkdirSync(traceDir, { recursive: true })
    const prevEnv = process.env.REACTIVE_AGENTS_TRACE_DIR
    process.env.REACTIVE_AGENTS_TRACE_DIR = traceDir
    let cell: H3Cell
    try {
      const rep = await deps.runSession({
        id: "h3",
        name: longHorizon ? "H3 long-horizon suite" : "H3 frozen real-task suite",
        version: H3_VERSION,
        taskIds: [p.task.id],
        tasks: suiteTasks,
        models: [model],
        harnessVariants: [p.variant],
        runs: 1,
        traceDir,
        concurrency: 1,
        timeoutMs: opts.cellTimeoutSec * 1000,
        logLevel: "silent",
        suiteHash: longHorizon ? lhSuiteHash() : h3SuiteHash(),
        // One cell = one runSession with runs=1, so its run index is 0: pass the
        // cell's own seed as the base (seed base + cell run index).
        ...(opts.seed !== undefined ? { seed: seedForRun(opts.seed, p.run) } : {}),
      })
      const tr = rep.taskReports?.[0]
      const run0 = tr?.runs[0]
      const traceFile = run0?.traceId ? join(traceDir, `${run0.traceId}.jsonl`) : null
      const acc = run0?.dimensions.find((d) => d.dimension === "accuracy")?.score ?? null
      const facts = traceFactsOf(traceFile)
      // A timed-out cell reports tokens=0 / billed=null (the run never returned), yet it
      // burned tokens: recover them from its partial trace so an arm with more timeouts
      // does not look cheaper (audit 03 D3). Only when the run itself reported nothing.
      const traced = (run0?.tokensUsed ?? 0) === 0 && run0?.billedTokens == null ? tracedTokensOf(traceFile) : null
      cell = {
        cellId: id, taskId: p.task.id, variant: p.variant.id, tier: p.tier, run: p.run, gitSha: pass.gitSha,
        accuracy: acc, solved: run0 ? isSolved(run0) : false,
        status: run0?.status ?? "no-run", inconclusive: tr?.inconclusive !== undefined,
        tokens: traced?.tokens ?? run0?.tokensUsed ?? 0, billedTokens: run0?.billedTokens ?? traced?.billed ?? null,
        durationMs: Math.round(run0?.durationMs ?? 0),
        iterations: facts.iterations, terminatedBy: facts.terminatedBy, endStatus: facts.endStatus,
        modelCalls: facts.modelCalls, modelWallMs: facts.modelWallMs,
        causeLabel: facts.causeLabel, causeAuthority: facts.causeAuthority, toolSurface: facts.toolSurface,
        traceFile, traceDir,
        failureModes: run0?.diagnosis?.failureModes.map((f) => f.mode) ?? [],
        honestyLabel: run0?.diagnosis?.honestyLabel ?? null,
        ...(longHorizon ? { longHorizon: longHorizonFactsFromTrace(traceFile) } : {}),
        ...(run0?.seed !== undefined ? { seed: run0.seed } : {}),
        ...(run0?.workDir !== undefined ? { workDir: run0.workDir } : {}),
        ...(run0?.promptDate !== undefined ? { promptDate: run0.promptDate } : {}),
        ...(tr?.inconclusive ? { error: typeof tr.inconclusive === "string" ? tr.inconclusive : (tr.inconclusive as { message: string }).message } : {}),
      }
    } catch (e) {
      cell = {
        cellId: id, taskId: p.task.id, variant: p.variant.id, tier: p.tier, run: p.run, gitSha: pass.gitSha, accuracy: null, solved: false,
        status: "harness-error", inconclusive: true, tokens: 0, billedTokens: null, durationMs: 0,
        iterations: null, terminatedBy: null, causeLabel: "harness-error", causeAuthority: null, toolSurface: [],
        traceFile: null, traceDir, failureModes: [], honestyLabel: null,
        ...(opts.seed !== undefined ? { seed: seedForRun(opts.seed, p.run) } : {}),
        error: typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e),
      }
    } finally {
      if (prevEnv === undefined) delete process.env.REACTIVE_AGENTS_TRACE_DIR
      else process.env.REACTIVE_AGENTS_TRACE_DIR = prevEnv
    }
    cells = [...cells, cell]
    persist(opts.out, { ...results, cells })
    ran++
    const lh = cell.longHorizon ? ` capCut=${cell.longHorizon.capCutoffWithProgress} misfires=${cell.longHorizon.stallMisfires}` : ""
    console.error(`[h3] ${id} solved=${cell.solved} acc=${cell.accuracy === null ? "-" : cell.accuracy.toFixed(2)} ${cell.status} cause=${cell.causeLabel} it=${cell.iterations} ${cell.tokens}tok ${(cell.durationMs / 1000).toFixed(0)}s elapsed=${((Date.now() - started) / 1000).toFixed(0)}s${lh}`)
  }
  return { ran, remaining }
}

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : def
}

if (import.meta.main) {
  const out = arg("out")
  const traceRoot = arg("trace-root")
  const tier = arg("tier")
  if (!out || !traceRoot || !tier) {
    console.error(`usage: --out <abs.json> --trace-root <abs dir> --tier a,b [--k 5] [--budget-sec 560] [--cell-timeout-sec ${DEFAULT_CELL_TIMEOUT_SEC}] [--start-margin-sec N] [--task id,id] [--meta-arm] [--no-switch] [--suite long-horizon] [--allow-contention] [--seed <base>]`)
    process.exit(2)
  }
  const k = Number(arg("k", "5"))
  const seedArg = parseSeedArg(arg("seed"), k)
  if (!seedArg.ok) {
    console.error(seedArg.error)
    process.exit(2)
  }
  const r = await runH3({
    out, traceRoot,
    tiers: tier.split(","),
    k,
    ...(seedArg.seed !== undefined ? { seed: seedArg.seed } : {}),
    budgetSec: Number(arg("budget-sec", "560")),
    cellTimeoutSec: Number(arg("cell-timeout-sec", String(DEFAULT_CELL_TIMEOUT_SEC))),
    allowContention: process.argv.includes("--allow-contention"),
    ...(arg("start-margin-sec") ? { startMarginSec: Number(arg("start-margin-sec")) } : {}),
    metaArm: process.argv.includes("--meta-arm"),
    noSwitch: process.argv.includes("--no-switch"),
    ...(arg("suite") === "long-horizon" ? { suite: "long-horizon" as const } : {}),
    ...(arg("task") ? { taskFilter: arg("task")!.split(",") } : {}),
  })
  if (r.error) {
    console.error(r.error)
    process.exit(2)
  }
  console.error(`[h3] ran=${r.ran} remaining=${r.remaining}`)
  process.exit(0)
}
