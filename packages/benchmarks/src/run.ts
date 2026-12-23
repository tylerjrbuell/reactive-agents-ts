// File: src/run.ts
import { writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import type { MultiModelReport } from "./types.js"
import { runBenchmarks } from "./runner.js"
import { runSession } from "./runner.js"
import { gateReceiptFor, powerWarningFor } from "./gate/on-path.js"
import { formatPassKSummary, statusCell } from "./report-format.js"
import { DEFAULT_LIFT_POLICY } from "./gate/types.js"
import { gateOptionsFor } from "./gate/options.js"
import { checkContention, collectProvenance, formatContention, preflightEntry } from "./preflight-provenance.js"
import { regressionGateSession } from "./sessions/regression-gate.js"
import { realWorldFullSession } from "./sessions/real-world-full.js"
import { competitorComparisonSession } from "./sessions/competitor-comparison.js"
import { localModelsSession } from "./sessions/local-models.js"
import { frontierSpotCheckSession } from "./sessions/frontier-spot-check.js"
import { m3AblationSession } from "./sessions/m3-ablation.js"
import { contextStressSession } from "./sessions/context-stress.js"
import { adaptiveAblationSession } from "./sessions/adaptive-ablation.js"
import { lowDeltaAblationSession } from "./sessions/low-delta-ablation.js"
import { clusterAGateSession } from "./sessions/cluster-a-gate.js"
import { crossTierStressSession } from "./sessions/cross-tier-stress.js"
import { thinkingAblationSession } from "./sessions/thinking-ablation.js"
import { publicCompetitorQwenSession, publicCompetitorCogitoSession, publicCompetitorSmokeSession } from "./sessions/public-competitor-bench.js"
import { featureCoverageSession } from "./sessions/feature-coverage.js"
import { longHorizonArmSession } from "./sessions/long-horizon-arm.js"
import { t0DeterministicSession } from "./sessions/t0-deterministic.js"
import { reliabilitySession } from "./sessions/reliability.js"
import { resourceMeterAblationSession } from "./sessions/resource-meter-ablation.js"
import { thinHarnessRegateSession } from "./sessions/thin-harness-regate.js"
import { saveBaseline, loadBaseline, computeDrift, exceedsThreshold, baselineCells, assertBaselineCells } from "./ci.js"
import { resolveTasks, assertNonEmptySelection } from "./session.js"
import { parseSeedArg } from "./seed.js"
import { sessionTaskPool } from "./all-tasks.js"
import type { BenchmarkSession, SessionReport } from "./types.js"

// Load workspace-root .env. Bun loads .env relative to cwd, but `bun run bench`
// invoked from `packages/benchmarks/` ignores the repo-root .env that holds
// the provider API keys — runs then silently terminate with `llm_error` at
// stream init. Walk up from this file's location to find the workspace root
// (package.json with `workspaces`) and load its .env if present.
//
// Called only at the CLI entry (bottom of this file), never at import: tests
// import this module for `parseArgs`, and an import-time load leaked the
// developer's keys and OLLAMA_ENDPOINT into the whole test process, which hid a
// CI-only failure (2026-12-02). Pinned by tests/run-import-side-effects.test.ts.
function loadWorkspaceEnv(): void {
  let dir = dirname(new URL(import.meta.url).pathname)
  while (dir !== "/") {
    const pkgPath = join(dir, "package.json")
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { workspaces?: unknown; name?: string }
        if (pkg.workspaces || pkg.name === "reactive-agents") {
          const envPath = join(dir, ".env")
          if (existsSync(envPath)) {
            for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
              const eq = line.indexOf("=")
              if (eq <= 0) continue
              const key = line.slice(0, eq).trim()
              if (!key || key.startsWith("#")) continue
              if (key in process.env) continue
              const raw = line.slice(eq + 1).trim()
              process.env[key] = raw.replace(/^['"]|['"]$/g, "")
            }
          }
          return
        }
      } catch { /* ignore non-JSON or unreadable */ }
    }
    dir = dirname(dir)
  }
}

function printSessionSummary(report: SessionReport): void {
  const ablation = report.ablation ?? []
  const taskReports = report.taskReports ?? []
  // Prefer ablation (cross-variant lift) when present; fall back to taskReports
  // so single-variant sessions still print meaningful counts + per-task scores.
  const tasks = ablation.length
    ? [...new Set(ablation.map(a => a.taskId))]
    : [...new Set(taskReports.map(r => r.taskId))]
  const models = ablation.length
    ? [...new Set(ablation.map(a => a.modelVariantId))]
    : [...new Set(taskReports.map(r => r.modelVariantId))]
  const variants = ablation.length
    ? ablation[0]?.variants.map(v => v.variantId) ?? []
    : [...new Set(taskReports.map(r => r.variantId))]

  console.log("\n  ┌─────────────────────────────────────────────────────────────┐")
  console.log(`  │  Session: ${report.sessionId} v${report.sessionVersion}`)
  console.log(`  │  SHA: ${report.gitSha}  ·  Tasks: ${tasks.length}  ·  Models: ${models.length}  ·  Variants: ${variants.join(" vs ")}`)
  console.log("  ├─────────────────────────────────────────────────────────────┤")

  // Per-task harness lift table (when multi-variant ablation is available)
  for (const model of models) {
    if (ablation.length) {
      console.log(`\n  Model: ${model}`)
      console.log(`  ${"Task".padEnd(30)} ${"Bare LLM".padEnd(10)} ${"RA Full".padEnd(10)} Lift`)
      console.log("  " + "─".repeat(60))

      for (const result of ablation.filter(a => a.modelVariantId === model)) {
        // Header says "RA Full" — pull the ra-full variant specifically, not
        // bestVariantId (whichever variant scored highest accuracy, which with
        // >2 variants is often a competitor, not RA). Using bestVariantId here
        // desynced this column from `harnessLift` (ra-full - bare-llm), producing
        // nonsensical rows like a 75%->95% task showing as "-75%" lift.
        const base = result.variants.find(v => v.variantId === result.baselineVariantId)
        const full = result.variants.find(v => v.variantId === "ra-full")
        const baseScore = base?.meanScores.find(s => s.dimension === "accuracy")?.score ?? 0
        const fullScore = full?.meanScores.find(s => s.dimension === "accuracy")?.score ?? 0
        const lift = result.harnessLift
        const liftStr = lift > 0 ? `+${(lift * 100).toFixed(0)}%` : `${(lift * 100).toFixed(0)}%`
        console.log(`  ${result.taskName.slice(0, 29).padEnd(30)} ${(baseScore * 100).toFixed(0).padStart(6)}%   ${(fullScore * 100).toFixed(0).padStart(6)}%   ${liftStr}`)
      }
    } else {
      // Single-variant session: emit accuracy + tokens + duration per task so
      // frontier sanity checks aren't flying blind.
      const rows = taskReports.filter(r => r.modelVariantId === model)
      if (rows.length === 0) continue
      console.log(`\n  Model: ${model}  ·  Variant: ${[...new Set(rows.map(r => r.variantId))].join(", ")}`)
      // `Ran` is liveness (did it crash?); `Solved` is correctness. These used to
      // be the same column, so a completed-but-wrong run rendered as a tick.
      console.log(`  ${"Task".padEnd(30)} ${"Acc".padEnd(8)} ${"Ran".padEnd(6)} ${"Tokens".padEnd(8)} ${"Dur".padEnd(6)} Solved`)
      console.log("  " + "─".repeat(80))
      for (const r of rows) {
        const acc = r.meanScores.find(s => s.dimension === "accuracy")?.score ?? 0
        const ran = `${(r.passRate * 100).toFixed(0)}%`
        const status = statusCell(r)
        const tokStr = r.meanTokens.toString()
        const durStr = `${(r.meanDurationMs / 1000).toFixed(1)}s`
        console.log(`  ${r.taskId.slice(0, 29).padEnd(30)} ${(acc * 100).toFixed(0).padStart(5)}%  ${ran.padEnd(6)} ${tokStr.padEnd(8)} ${durStr.padEnd(6)} ${status}`)
      }
    }
  }

  // Dimension summary
  if (report.dimensionSummary?.length) {
    console.log("\n  Dimension scores by variant:")
    for (const dim of report.dimensionSummary) {
      const scores = dim.byVariant.map(v => `${v.variantId}: ${(v.meanScore * 100).toFixed(0)}%`).join("  ")
      console.log(`    ${dim.dimension.padEnd(22)} ${scores}`)
    }
  }

  // pass^k reliability (tau-bench): only prints when every measured cell of a
  // variant has n >= k for some k — absent at n=1, so most sessions gain a
  // line only at runs >= 2.
  const passK = formatPassKSummary(report)
  if (passK) console.log(`\n${passK}`)

  console.log("\n  └─────────────────────────────────────────────────────────────┘\n")
}

/** Sessions `--session <id>` can run. Exported so tests can pin a registration. */
export const SESSIONS: Record<string, BenchmarkSession> = {
  "t0-deterministic":      t0DeterministicSession,
  "reliability":           reliabilitySession,
  "feature-coverage":      featureCoverageSession,
  "long-horizon-arm":      longHorizonArmSession,
  "regression-gate":       regressionGateSession,
  "real-world-full":       realWorldFullSession,
  "competitor-comparison": competitorComparisonSession,
  "local-models":          localModelsSession,
  "frontier-spot-check":   frontierSpotCheckSession,
  "m3-ablation":           m3AblationSession,
  "context-stress":        contextStressSession,
  "adaptive-ablation":     adaptiveAblationSession,
  "resource-meter-ablation": resourceMeterAblationSession,
  "thin-harness-regate":   thinHarnessRegateSession,
  "low-delta-ablation":    lowDeltaAblationSession,
  "cluster-a-gate":        clusterAGateSession,
  "cross-tier-stress":     crossTierStressSession,
  "thinking-ablation":     thinkingAblationSession(),
  "public-competitor-qwen3-14b": publicCompetitorQwenSession,
  "public-competitor-cogito-8b": publicCompetitorCogitoSession,
  "public-competitor-smoke": publicCompetitorSmokeSession,
}

export interface CliArgs {
  // Legacy flags
  provider?: string
  model?: string
  tiers?: string[]
  taskIds?: string[]
  variantIds?: string[]
  output?: string
  /** `[baselineVariantId, candidateVariantId]` for the on-path lift gate. */
  gate?: string[]
  timeoutSec?: number
  // v2 flags
  session?: string
  modelIds?: string[]
  runs?: number
  saveBaseline?: boolean
  ci?: boolean
  baselinePath?: string
  verbose?: boolean
  judgeUrl?: string
  allowContention?: boolean
  /** Raw `--seed <base>` (validated by `parseSeedArg`): run i of every arm uses seed base+i. */
  seed?: string
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!
    const next = argv[i + 1]
    switch (flag) {
      case "--provider":     args.provider = next; i++; break
      case "--model":        args.model = next; i++; break
      case "--tier":         args.tiers = next?.split(","); i++; break
      case "--task":         args.taskIds = next?.split(","); i++; break
      case "--variant":      args.variantIds = next?.split(","); i++; break
      case "--output":       args.output = next; i++; break
      case "--timeout":      args.timeoutSec = next ? parseInt(next, 10) : undefined; i++; break
      case "--session":      args.session = next; i++; break
      case "--models":       args.modelIds = next?.split(","); i++; break
      case "--runs":         args.runs = next ? parseInt(next, 10) : undefined; i++; break
      case "--save-baseline":args.saveBaseline = true; break
      case "--ci":           args.ci = true; break
      case "--baseline":     args.baselinePath = next; i++; break
      case "--verbose":      args.verbose = true; break
      case "--judge-url":    args.judgeUrl = next; i++; break
      // `--gate <baselineVariantId>,<candidateVariantId>` — print the lift-gate
      // verdict for this session's report instead of leaving the means to be
      // eyeballed. The gate had zero production callers before 2026-07-09.
      case "--gate":         args.gate = next?.split(","); i++; break
      // Run despite host contention (foreign Ollama model/client, high load); recorded in provenance.
      case "--allow-contention": args.allowContention = true; break
      // `--seed <base>` — seeded paired runs (seed.ts): run i of every variant
      // decodes with seed base+i, so the gate's arms pair per run index.
      case "--seed":         args.seed = next; i++; break
    }
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  // ── v2 path: named session ───────────────────────────────────────────────
  if (args.session) {
    const sessionDef = SESSIONS[args.session]
    if (!sessionDef) {
      console.error(`Unknown session: ${args.session}. Available: ${Object.keys(SESSIONS).join(", ")}`)
      process.exit(1)
    }

    let session = args.runs ? { ...sessionDef, runs: args.runs } : sessionDef
    if (args.taskIds?.length) session = { ...session, taskIds: args.taskIds, tiers: undefined } as typeof session
    // A CLI run that would measure NOTHING must fail here, before a report of
    // zeros is printed and written. (A zero-cell `runSession` is still a legal
    // library call — preflight/reproducibility tests use it deliberately — so
    // the guard lives at the reporting boundary, not inside runSession.)
    // --variant: run a subset of the session's harness variants. The fix-
    // iteration workhorse — verifying one kernel change against one failing
    // cell costs 1 variant, not 6 (feedback-loop amplification, 2026-07-07).
    if (args.variantIds?.length) {
      const want = args.variantIds
      const harnessVariants = (session.harnessVariants ?? []).filter(v => want.includes(v.id))
      if (harnessVariants.length === 0) {
        console.error(`--variant matched nothing. Session "${session.id}" has: ${(session.harnessVariants ?? []).map(v => v.id).join(", ")}`)
        process.exit(1)
      }
      session = { ...session, harnessVariants } as typeof session
    }
    if (args.verbose) session = { ...session, logLevel: "verbose" } as typeof session
    if (args.judgeUrl) session = { ...session, judgeUrl: args.judgeUrl } as typeof session
    const seedArg = parseSeedArg(args.seed, session.runs ?? 1)
    if (!seedArg.ok) {
      console.error(seedArg.error)
      process.exit(2)
    }
    if (seedArg.seed !== undefined) session = { ...session, seed: seedArg.seed } as typeof session
    // Filter the session's models to a subset (by id or model string), keeping
    // each model's declared contextTier — e.g. run frontier tiers now and add
    // the local tier later. NOTE: runner.ts's output-file writer does a
    // shallow `{...existing, ...sessionReport}` merge, which overwrites
    // (not merges) `taskReports` across invocations — splitting a session
    // across multiple --models runs against the same --output will clobber
    // earlier cells, not accumulate them.
    if (args.modelIds?.length) {
      const want = args.modelIds
      const models = session.models.filter(m => want.includes(m.id) || want.includes(m.model))
      if (models.length === 0) {
        console.error(`--models matched nothing. Session "${session.id}" has: ${session.models.map(m => m.id).join(", ")}`)
        process.exit(1)
      }
      session = { ...session, models } as typeof session
    }
    // Allow swapping the session's model via CLI: `--provider gemini --model gemini-2.5-pro`
    // Useful for spot-checking a session against a single non-default provider
    // without authoring a new session config.
    if (args.provider || args.model) {
      const provider = args.provider ?? session.models[0]?.provider
      const model = args.model ?? session.models[0]?.model
      if (provider && model) {
        session = { ...session, models: [{ id: model, provider, model, contextTier: session.models[0]?.contextTier ?? "standard" }] } as typeof session
      }
    }
    // Resolve against the same pool runSession uses (the session's own tasks
    // when it carries them), or a session with capped/frozen task copies fails
    // here although runSession would have found every task.
    const taskPool = sessionTaskPool(session)
    assertNonEmptySelection({
      tasks: resolveTasks(session, taskPool),
      variants: session.harnessVariants,
      ...(session.taskIds ? { requestedTaskIds: session.taskIds } : {}),
      ...(args.variantIds ? { requestedVariantIds: args.variantIds } : {}),
      available: taskPool.map((t) => t.id),
    })
    const outputPath = args.output ?? "apps/docs/src/data/benchmark-report.json"
    const baselinePath = args.baselinePath ?? `benchmark-baselines/${args.session}.json`

    // Contention preflight (audit 03 D4): a foreign Ollama model/client or a loaded host
    // stalls cells, and a stalled cell scores as a model failure. Refuse unless
    // --allow-contention; either way the finding is recorded in the report's provenance.
    const ollamaModels = session.models.filter((m) => m.provider === "ollama").map((m) => m.model)
    const contention = ollamaModels.length > 0 ? await checkContention(ollamaModels) : undefined
    if (contention && !contention.ok) {
      console.error(formatContention(contention, args.allowContention === true))
      if (!args.allowContention) process.exit(2)
    }

    const report = await runSession(session, args.output ? outputPath : undefined)
    if (args.output) {
      // Stamp provenance into the persisted report (runSession wrote it; merge, never replace).
      const provenance = await collectProvenance({
        gitSha: report.gitSha,
        cellTimeoutSec: session.timeoutMs !== undefined ? session.timeoutMs / 1000 : null,
        startMarginSec: null,
        budgetSec: null,
        models: ollamaModels,
        preflight: contention ? [preflightEntry(contention, args.allowContention === true)] : [],
      })
      const persisted: unknown = JSON.parse(readFileSync(outputPath, "utf8"))
      if (typeof persisted === "object" && persisted !== null) {
        writeFileSync(outputPath, JSON.stringify({ ...persisted, provenance }, null, 2), "utf8")
      }
    }
    printSessionSummary(report)

    // The gate is ON the session path (wiring audit 2026-07-09). The power
    // warning is unconditional: a multi-variant table whose cells are too thin
    // to compare must never be printed without saying so.
    const warning = powerWarningFor(report)
    if (warning) console.log(warning)
    if (args.gate) {
      const [baseline, candidate] = args.gate
      if (baseline && candidate) {
        console.log("")
        // One options builder shared with `rax eval gate` (long-horizon class
        // routing + token-free local tiers; audit 01 D7).
        console.log(gateReceiptFor(report, baseline, candidate, DEFAULT_LIFT_POLICY, gateOptionsFor(session.models)))
      }
    }

    if (args.saveBaseline) {
      const cells = baselineCells(report)
      assertBaselineCells(cells)
      saveBaseline(cells, report.gitSha, baselinePath)
      console.log(`Baseline saved to ${baselinePath} (${cells.length} cells @ ${report.gitSha})`)
    }

    if (args.ci) {
      const baseline = loadBaseline(baselinePath)
      if (!baseline) {
        // "No baseline" used to WARN and pass. A drift gate that greens itself
        // when the comparison is missing is not a gate.
        console.error(`CI FAIL: no baseline at ${baselinePath}. Run --save-baseline first, or drop --ci.`)
        process.exit(1)
      } else {
        const drift = computeDrift(baseline.reports, baselineCells(report), baseline.gitSha)
        if (drift.droppedCells.length > 0) {
          console.error(`CI FAIL: ${drift.droppedCells.length} baseline cell(s) were not measured this run:`)
          for (const c of drift.droppedCells) console.error(`  ${c.taskId} / ${c.variantId}`)
        }
        if (exceedsThreshold(drift)) {
          console.error(`CI FAIL: ${drift.regressions.length} regressions detected. Max delta: ${drift.maxRegressionDelta.toFixed(3)}`)
          for (const r of drift.regressions) {
            console.error(`  ${r.taskId} / ${r.variantId} / ${r.dimension}: ${r.baselineScore.toFixed(2)} → ${r.currentScore.toFixed(2)} (${r.delta.toFixed(2)})`)
          }
          process.exit(1)
        }
        console.log(`CI PASS: no significant regressions (${drift.improvements.length} improvements)`)
      }
    }

    // A PARTIAL sweep must not exit 0 (2026-07-26). `partialMeasurement` was
    // written to the report and read by nobody: a run whose cells went
    // unmeasured — judge outage, preflight violation — exited success, and the
    // only trace was a field inside a JSON file no one opens on a green run.
    // Naming the cells here is the point: "it passed" and "it did not measure"
    // must not look the same from the outside.
    if (report.partialMeasurement) {
      const cells = report.inconclusiveCells ?? []
      console.error(`\nINCOMPLETE MEASUREMENT: ${cells.length} cell(s) were not measured.`)
      for (const c of cells) {
        // `c.reason` is `PreFlightViolation | InconclusiveReason` — the former
        // is an object (its human-readable text lives in `.message`), the
        // latter a plain string. Interpolating the union directly stringified
        // a PreFlightViolation to the literal text "[object Object]" — live QA,
        // 2026-08-16 (gemma4:e4b / rw-4, capability-source fallback).
        const reasonText = typeof c.reason === "string" ? c.reason : c.reason.message
        console.error(`  ${c.taskId} / ${c.modelVariantId} / ${c.variantId} — ${reasonText}`)
      }
      console.error(`These cells are excluded from every mean, lift and pass^k above.`)
      process.exit(1)
    }

    return
  }

  // ── Legacy path: runBenchmarks() ────────────────────────────────────────
  const provider = (args.provider ?? "anthropic") as Parameters<typeof runBenchmarks>[0]["provider"]
  const report = await runBenchmarks({
    provider,
    model: args.model,
    tiers: args.tiers as Parameters<typeof runBenchmarks>[0]["tiers"],
    taskIds: args.taskIds,
    timeoutMs: args.timeoutSec ? args.timeoutSec * 1000 : undefined,
  })

  if (args.output) {
    let existing: MultiModelReport = { generatedAt: new Date().toISOString(), runs: [] }
    try { existing = JSON.parse(readFileSync(args.output, "utf8")) as MultiModelReport } catch {}
    const updated: MultiModelReport = {
      generatedAt: new Date().toISOString(),
      runs: [
        ...existing.runs.filter(r => !(r.provider === report.provider && r.model === report.model)),
        report,
      ],
    }
    mkdirSync(dirname(args.output), { recursive: true })
    writeFileSync(args.output, JSON.stringify(updated, null, 2), "utf8")
    console.log(`\n  Report written to ${args.output}`)
  }
}

// CLI entry only (`bun run src/run.ts ...`). Importing this module (tests use
// `parseArgs`) must not load the .env or start a benchmark run.
if (import.meta.main) {
  loadWorkspaceEnv()
  main().catch(e => { console.error(e); process.exit(1) })
}
